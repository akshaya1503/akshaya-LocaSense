import json
import os
from contextlib import asynccontextmanager
from typing import Dict
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

from database import (
    init_db,
    save_user_location,
    get_active_sharing_locations,
    create_sos_alert_entry,
    get_active_session_sos_alerts,
    stop_user_location_sharing,
    register_or_get_user,
    authenticate_user,
    save_chat_message,
    get_session_chat_messages
)
from models import LocationUpdate, SOSCreate, AuthRequest

@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    yield

app = FastAPI(title="LocaSense - Mutual Location Assistance API", lifespan=lifespan)

# Enable CORS for local testing
allowed_origins = [
    origin.strip()
    for origin in os.getenv("LOCASENSE_ALLOWED_ORIGINS", "*").split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=allowed_origins != ["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory WebSocket connection manager
class ConnectionManager:
    def __init__(self):
        # session_id -> {user_id: WebSocket}
        self.active_connections: Dict[str, Dict[str, WebSocket]] = {}
        # session_id -> {user_id: user_name}
        self.user_names: Dict[str, Dict[str, str]] = {}

    async def connect(self, session_id: str, user_id: str, user_name: str, websocket: WebSocket):
        await websocket.accept()
        if session_id not in self.active_connections:
            self.active_connections[session_id] = {}
            self.user_names[session_id] = {}
        self.active_connections[session_id][user_id] = websocket
        self.user_names[session_id][user_id] = user_name

        # Notify peers about the new user
        await self.broadcast(
            session_id,
            {
                "type": "USER_JOINED",
                "user_id": user_id,
                "user_name": user_name,
                "active_users": list(self.user_names[session_id].values())
            },
            exclude_user=user_id
        )

    def disconnect(self, session_id: str, user_id: str):
        if session_id in self.active_connections and user_id in self.active_connections[session_id]:
            user_name = self.user_names[session_id].get(user_id, "Unknown")
            del self.active_connections[session_id][user_id]
            del self.user_names[session_id][user_id]
            if not self.active_connections[session_id]:
                del self.active_connections[session_id]
                del self.user_names[session_id]
            return user_name
        return None

    async def broadcast(self, session_id: str, message: dict, exclude_user: str = None):
        if session_id in self.active_connections:
            for uid, connection in list(self.active_connections[session_id].items()):
                if exclude_user and uid == exclude_user:
                    continue
                try:
                    await connection.send_text(json.dumps(message))
                except Exception:
                    # Connection closed uncleanly
                    pass

manager = ConnectionManager()

# WebSocket Endpoint
@app.websocket("/ws/{session_id}/{user_id}")
async def websocket_endpoint(websocket: WebSocket, session_id: str, user_id: str, name: str = "User"):
    await manager.connect(session_id, user_id, name, websocket)
    try:
        # Send current session participants and latest known locations upon connecting
        latest_locations = get_active_sharing_locations(session_id)
        await websocket.send_text(json.dumps({
            "type": "INITIAL_STATE",
            "session_id": session_id,
            "peers": latest_locations,
            "active_users": list(manager.user_names.get(session_id, {}).values())
        }))

        while True:
            raw_data = await websocket.receive_text()
            data = json.loads(raw_data)
            msg_type = data.get("type")

            if msg_type == "LOCATION_UPDATE":
                payload = data.get("payload", {})
                lat = payload.get("latitude")
                lng = payload.get("longitude")
                accuracy = payload.get("accuracy")
                speed = payload.get("speed")
                timestamp = payload.get("timestamp")
                user_name = payload.get("user_name", name)

                if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
                    continue
                if not (-90 <= lat <= 90 and -180 <= lng <= 180):
                    continue
                user_name = str(user_name)[:40]

                # Persist to SQLite
                save_user_location(
                    session_id=session_id,
                    user_id=user_id,
                    user_name=user_name,
                    latitude=lat,
                    longitude=lng,
                    accuracy=accuracy,
                    speed=speed,
                    timestamp=timestamp
                )

                # Broadcast to session peers
                await manager.broadcast(
                    session_id,
                    {
                        "type": "PEER_LOCATION",
                        "user_id": user_id,
                        "user_name": user_name,
                        "latitude": lat,
                        "longitude": lng,
                        "accuracy": accuracy,
                        "speed": speed,
                        "timestamp": timestamp
                    },
                    exclude_user=user_id
                )

            elif msg_type == "SOS_ALERT":
                payload = data.get("payload", {})
                user_name = payload.get("user_name", name)
                lat = payload.get("latitude", 0.0)
                lng = payload.get("longitude", 0.0)
                msg = payload.get("message", "Emergency assistance requested!")

                if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
                    continue
                if not (-90 <= lat <= 90 and -180 <= lng <= 180):
                    continue
                user_name = str(user_name)[:40]
                msg = str(msg)[:300]

                create_sos_alert_entry(
                    session_id=session_id,
                    user_id=user_id,
                    user_name=user_name,
                    message=msg,
                    latitude=lat,
                    longitude=lng
                )

                await manager.broadcast(
                    session_id,
                    {
                        "type": "SOS_ALERT",
                        "user_id": user_id,
                        "user_name": user_name,
                        "message": msg,
                        "latitude": lat,
                        "longitude": lng
                    }
                )

            elif msg_type == "STOP_SHARING":
                stop_user_location_sharing(user_id=user_id, session_id=session_id)

            elif msg_type == "CHAT_MESSAGE":
                payload = data.get("payload", {})
                message = str(payload.get("message", "")).strip()[:1000]
                user_name = str(payload.get("user_name", name))[:40]
                if message:
                    saved = save_chat_message(
                        session_id=session_id,
                        user_id=user_id,
                        user_name=user_name,
                        message=message,
                    )
                    if saved:
                        await manager.broadcast(session_id, {
                            "type": "CHAT_MESSAGE",
                            "payload": saved,
                        })

    except WebSocketDisconnect:
        stop_user_location_sharing(user_id=user_id, session_id=session_id)
        ex_name = manager.disconnect(session_id, user_id)
        if ex_name:
            await manager.broadcast(session_id, {
                "type": "USER_LEFT",
                "user_id": user_id,
                "user_name": ex_name
            })
    except Exception as e:
        manager.disconnect(session_id, user_id)

# REST Endpoints
@app.get("/api/health")
def health_check():
    return {"status": "ok", "app": "LocaSense Backend"}

@app.post("/api/auth/register")
def register(auth: AuthRequest):
    name = str(auth.name or "User").strip()[:40]
    username = str(auth.username).strip().lower()
    password = str(auth.password)
    if len(username) < 3:
        raise HTTPException(status_code=400, detail="Username must be at least 3 characters.")
    if len(password) < 6:
        raise HTTPException(status_code=400, detail="Password must be at least 6 characters.")
    user = register_or_get_user(name=name, username=username, password=password)
    if not user:
        raise HTTPException(status_code=409, detail="Username already exists.")
    return {"user": {"id": user["id"], "name": user["name"], "username": user["username"]}}

@app.post("/api/auth/login")
def login(auth: AuthRequest):
    username = str(auth.username).strip().lower()
    password = str(auth.password)
    user = authenticate_user(username=username, password=password)
    if not user:
        raise HTTPException(status_code=401, detail="Invalid username or password.")
    return {"user": {"id": user["id"], "name": user["name"], "username": user["username"]}}

@app.get("/api/session/{session_id}/locations")
def get_locations(session_id: str):
    return {"session_id": session_id, "locations": get_active_sharing_locations(session_id)}

@app.get("/api/session/{session_id}/alerts")
def get_alerts(session_id: str):
    return {"session_id": session_id, "alerts": get_active_session_sos_alerts(session_id)}

@app.post("/api/session/{session_id}/alert")
def create_alert(session_id: str, alert: SOSCreate):
    saved_alert = create_sos_alert_entry(
        session_id=session_id,
        user_id=alert.user_id,
        user_name=alert.user_name,
        message=alert.message,
        latitude=alert.latitude,
        longitude=alert.longitude
    )
    return {"status": "created", "alert": saved_alert}

@app.get("/api/session/{session_id}/chat")
def get_chat(session_id: str):
    return {"session_id": session_id, "messages": get_session_chat_messages(session_id)}

# Serve frontend static files
frontend_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "frontend"))
if os.path.isdir(frontend_dir):
    @app.get("/login")
    def serve_login():
        return FileResponse(os.path.join(frontend_dir, "index.html"))

    @app.get("/register")
    def serve_register():
        return FileResponse(os.path.join(frontend_dir, "index.html"))

    app.mount("/", StaticFiles(directory=frontend_dir, html=True), name="frontend")
