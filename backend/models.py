from pydantic import BaseModel, Field
from typing import Optional, List, Dict, Any

# User Models
class UserRegister(BaseModel):
    name: str
    username: str
    password: Optional[str] = "demo123"

class UserLogin(BaseModel):
    username: str
    password: Optional[str] = "demo123"

class AuthRequest(BaseModel):
    name: Optional[str] = "User"
    username: str
    password: str = "demo123"

class UserResponse(BaseModel):
    id: str
    name: str
    username: str
    created_at: str

# Session Models
class SessionCreate(BaseModel):
    user_id: Optional[str] = None
    user_name: Optional[str] = None

class SessionJoin(BaseModel):
    session_code: str
    user_id: str
    user_name: str

class SessionLeave(BaseModel):
    session_id: str
    user_id: str

# Location Models
class LocationUpdate(BaseModel):
    user_id: str
    session_id: str
    user_name: str
    latitude: float
    longitude: float
    accuracy: Optional[float] = 10.0
    speed: Optional[float] = 0.0
    timestamp: Optional[str] = None
    sharing_enabled: bool = True

class LocationStop(BaseModel):
    user_id: str
    session_id: str

# Assistance Request Models
class AssistanceRequestCreate(BaseModel):
    requester_id: str
    requester_name: str
    responder_id: str
    responder_name: str
    session_id: str
    message: Optional[str] = "Assistance requested!"

class AssistanceAction(BaseModel):
    request_id: str
    session_id: str
    user_id: str
    action: str  # ACCEPT, DECLINE, CANCEL, COMPLETE

# SOS Models
class SOSCreate(BaseModel):
    user_id: str
    user_name: str
    session_id: str
    latitude: float
    longitude: float
    message: Optional[str] = "EMERGENCY SOS: Immediate assistance required!"

class SOSAction(BaseModel):
    sos_id: str
    session_id: str
    user_id: str
    user_name: Optional[str] = None
    action: str  # ACKNOWLEDGE, CANCEL
