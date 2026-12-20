import sqlite3
import os
import uuid
import hashlib
from datetime import datetime, timezone

DB_PATH = os.path.join(os.path.dirname(__file__), "locasense.db")

def get_connection():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def current_iso():
    return datetime.now(timezone.utc).isoformat()

def hash_password(password: str) -> str:
    return hashlib.sha256(password.encode("utf-8")).hexdigest()

def init_db():
    with get_connection() as conn:
        cursor = conn.cursor()

        # 1. USERS
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)

        # 2. SESSIONS
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                session_code TEXT UNIQUE NOT NULL,
                created_by TEXT,
                created_at TEXT NOT NULL
            )
        """)

        # 3. SESSION_MEMBERS
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS session_members (
                session_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                user_name TEXT NOT NULL,
                joined_at TEXT NOT NULL,
                PRIMARY KEY (session_id, user_id)
            )
        """)

        # 4. LOCATIONS
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS locations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                user_name TEXT NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                accuracy REAL,
                speed REAL,
                timestamp TEXT NOT NULL,
                sharing_enabled INTEGER DEFAULT 1
            )
        """)
        cursor.execute("PRAGMA table_info(locations)")
        location_columns = {row[1] for row in cursor.fetchall()}
        if "sharing_enabled" not in location_columns:
            cursor.execute("ALTER TABLE locations ADD COLUMN sharing_enabled INTEGER DEFAULT 1")

        # 5. ASSISTANCE_REQUESTS
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS assistance_requests (
                id TEXT PRIMARY KEY,
                requester_id TEXT NOT NULL,
                requester_name TEXT NOT NULL,
                responder_id TEXT NOT NULL,
                responder_name TEXT NOT NULL,
                session_id TEXT NOT NULL,
                status TEXT NOT NULL,
                message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)

        # 6. SOS_ALERTS
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sos_alerts (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                user_name TEXT NOT NULL,
                session_id TEXT NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                status TEXT NOT NULL,
                message TEXT,
                acknowledged_by TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("PRAGMA table_info(sos_alerts)")
        sos_columns = {row[1] for row in cursor.fetchall()}
        sos_alters = {
            "message": "ALTER TABLE sos_alerts ADD COLUMN message TEXT",
            "acknowledged_by": "ALTER TABLE sos_alerts ADD COLUMN acknowledged_by TEXT",
            "created_at": "ALTER TABLE sos_alerts ADD COLUMN created_at TEXT",
            "updated_at": "ALTER TABLE sos_alerts ADD COLUMN updated_at TEXT",
        }
        for column, statement in sos_alters.items():
            if column not in sos_columns:
                cursor.execute(statement)

        # 7. CHAT_MESSAGES
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS chat_messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                user_name TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        conn.commit()

# --- User Management ---
def register_or_get_user(name: str, username: str, password: str = "demo123"):
    username_clean = username.strip().lower()
    pw_hash = hash_password(password)
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM users WHERE username = ?", (username_clean,))
        existing = cursor.fetchone()
        if existing:
            if existing["password_hash"] != pw_hash:
                return None
            cursor.execute("UPDATE users SET name = ? WHERE id = ?", (name, existing["id"]))
            conn.commit()
            return dict(existing)

        user_id = f"usr_{uuid.uuid4().hex[:8]}"
        now = current_iso()
        cursor.execute("""
            INSERT INTO users (id, name, username, password_hash, created_at)
            VALUES (?, ?, ?, ?, ?)
        """, (user_id, name, username_clean, pw_hash, now))
        conn.commit()
        return {"id": user_id, "name": name, "username": username_clean, "created_at": now}

def authenticate_user(username: str, password: str = "demo123"):
    username_clean = username.strip().lower()
    pw_hash = hash_password(password)
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM users WHERE username = ?", (username_clean,))
        user = cursor.fetchone()
        if user and user["password_hash"] == pw_hash:
            return dict(user)
        return None

def save_chat_message(session_id: str, user_id: str, user_name: str, message: str):
    message_id = f"msg_{uuid.uuid4().hex[:10]}"
    now = current_iso()
    clean_message = str(message).strip()[:1000]
    if not clean_message:
        return None
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO chat_messages (id, session_id, user_id, user_name, message, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        """, (message_id, session_id, user_id, user_name[:40], clean_message, now))
        conn.commit()
        return {
            "id": message_id,
            "session_id": session_id,
            "user_id": user_id,
            "user_name": user_name[:40],
            "message": clean_message,
            "created_at": now,
        }

def get_session_chat_messages(session_id: str, limit: int = 100):
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT id, session_id, user_id, user_name, message, created_at
            FROM chat_messages
            WHERE session_id = ?
            ORDER BY created_at ASC
            LIMIT ?
        """, (session_id, max(1, min(limit, 200))))
        return [dict(row) for row in cursor.fetchall()]

# --- Session Management ---
def create_new_session(user_id: str = None, session_code: str = None):
    if not session_code:
        # Standard format: SAFE-XXXX
        session_code = f"SAFE-{uuid.uuid4().hex[:4].upper()}"
    else:
        session_code = session_code.strip().upper()

    session_id = f"sess_{uuid.uuid4().hex[:10]}"
    now = current_iso()
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM sessions WHERE session_code = ?", (session_code,))
        existing = cursor.fetchone()
        if existing:
            return dict(existing)

        cursor.execute("""
            INSERT INTO sessions (id, session_code, created_by, created_at)
            VALUES (?, ?, ?, ?)
        """, (session_id, session_code, user_id, now))
        conn.commit()
        return {"id": session_id, "session_code": session_code, "created_by": user_id, "created_at": now}

def get_session_by_code(session_code: str):
    code_clean = session_code.strip().upper()
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM sessions WHERE session_code = ?", (code_clean,))
        row = cursor.fetchone()
        return dict(row) if row else None

def join_session_member(session_id: str, user_id: str, user_name: str):
    now = current_iso()
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO session_members (session_id, user_id, user_name, joined_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(session_id, user_id) DO UPDATE SET
                user_name = excluded.user_name,
                joined_at = excluded.joined_at
        """, (session_id, user_id, user_name, now))
        conn.commit()

def leave_session_member(session_id: str, user_id: str):
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM session_members WHERE session_id = ? AND user_id = ?", (session_id, user_id))
        # Also mark location sharing disabled for this session
        cursor.execute("""
            UPDATE locations SET sharing_enabled = 0
            WHERE session_id = ? AND user_id = ?
        """, (session_id, user_id))
        conn.commit()

def get_session_members_list(session_id: str):
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT user_id, user_name, joined_at FROM session_members WHERE session_id = ?", (session_id,))
        rows = cursor.fetchall()
        return [dict(r) for r in rows]

# --- Location Management (Strict Opt-in & Privacy) ---
def save_user_location(user_id: str, session_id: str, user_name: str, latitude: float, longitude: float,
                       accuracy: float = 10.0, speed: float = 0.0, timestamp: str = None, sharing_enabled: bool = True):
    if not timestamp:
        timestamp = current_iso()
    sharing_int = 1 if sharing_enabled else 0
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO locations (user_id, session_id, user_name, latitude, longitude, accuracy, speed, timestamp, sharing_enabled)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (user_id, session_id, user_name, latitude, longitude, accuracy, speed, timestamp, sharing_int))
        conn.commit()

def stop_user_location_sharing(user_id: str, session_id: str):
    now = current_iso()
    with get_connection() as conn:
        cursor = conn.cursor()
        # Mark recent locations as sharing disabled
        cursor.execute("""
            UPDATE locations SET sharing_enabled = 0
            WHERE session_id = ? AND user_id = ?
        """, (session_id, user_id))
        conn.commit()

def get_active_sharing_locations(session_id: str):
    """
    Returns only the most recent location for users whose latest record has sharing_enabled = 1.
    Never exposes locations of users who disabled sharing.
    """
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT l.user_id, l.session_id, l.user_name, l.latitude, l.longitude, l.accuracy, l.speed, l.timestamp, l.sharing_enabled
            FROM locations l
            INNER JOIN (
                SELECT user_id, MAX(id) AS max_id
                FROM locations
                WHERE session_id = ?
                GROUP BY user_id
            ) latest ON l.id = latest.max_id
            WHERE l.sharing_enabled = 1
        """, (session_id,))
        rows = cursor.fetchall()
        return [dict(r) for r in rows]

# --- Assistance Requests ---
def create_assistance_request_entry(requester_id: str, requester_name: str, responder_id: str, responder_name: str,
                                   session_id: str, message: str = "Assistance requested!"):
    req_id = f"req_{uuid.uuid4().hex[:8]}"
    now = current_iso()
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO assistance_requests (id, requester_id, requester_name, responder_id, responder_name, session_id, status, message, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'REQUESTED', ?, ?, ?)
        """, (req_id, requester_id, requester_name, responder_id, responder_name, session_id, message, now, now))
        conn.commit()
        return {
            "id": req_id,
            "requester_id": requester_id,
            "requester_name": requester_name,
            "responder_id": responder_id,
            "responder_name": responder_name,
            "session_id": session_id,
            "status": "REQUESTED",
            "message": message,
            "created_at": now,
            "updated_at": now
        }

def update_assistance_request_status(request_id: str, status: str):
    now = current_iso()
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE assistance_requests
            SET status = ?, updated_at = ?
            WHERE id = ?
        """, (status.upper(), now, request_id))
        conn.commit()
        cursor.execute("SELECT * FROM assistance_requests WHERE id = ?", (request_id,))
        row = cursor.fetchone()
        return dict(row) if row else None

def get_session_assistance_requests(session_id: str):
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT * FROM assistance_requests
            WHERE session_id = ?
            ORDER BY created_at DESC
            LIMIT 30
        """, (session_id,))
        rows = cursor.fetchall()
        return [dict(r) for r in rows]

# --- SOS Alerts ---
def create_sos_alert_entry(user_id: str, user_name: str, session_id: str, latitude: float, longitude: float, message: str = "EMERGENCY SOS"):
    sos_id = f"sos_{uuid.uuid4().hex[:8]}"
    now = current_iso()
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO sos_alerts (id, user_id, user_name, session_id, latitude, longitude, status, message, acknowledged_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, NULL, ?, ?)
        """, (sos_id, user_id, user_name, session_id, latitude, longitude, message, now, now))
        conn.commit()
        return {
            "id": sos_id,
            "user_id": user_id,
            "user_name": user_name,
            "session_id": session_id,
            "latitude": latitude,
            "longitude": longitude,
            "status": "ACTIVE",
            "message": message,
            "acknowledged_by": None,
            "created_at": now,
            "updated_at": now
        }

def update_sos_alert_status(sos_id: str, status: str, acknowledged_by: str = None):
    now = current_iso()
    with get_connection() as conn:
        cursor = conn.cursor()
        if acknowledged_by:
            cursor.execute("""
                UPDATE sos_alerts
                SET status = ?, acknowledged_by = ?, updated_at = ?
                WHERE id = ?
            """, (status.upper(), acknowledged_by, now, sos_id))
        else:
            cursor.execute("""
                UPDATE sos_alerts
                SET status = ?, updated_at = ?
                WHERE id = ?
            """, (status.upper(), now, sos_id))
        conn.commit()
        cursor.execute("SELECT * FROM sos_alerts WHERE id = ?", (sos_id,))
        row = cursor.fetchone()
        return dict(row) if row else None

def get_active_session_sos_alerts(session_id: str):
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT * FROM sos_alerts
            WHERE session_id = ? AND status IN ('ACTIVE', 'ACKNOWLEDGED')
            ORDER BY created_at DESC
        """, (session_id,))
        rows = cursor.fetchall()
        return [dict(r) for r in rows]
