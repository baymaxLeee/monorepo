from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from typing import ClassVar as _ClassVar, Optional as _Optional

DESCRIPTOR: _descriptor.FileDescriptor

class ReadMemoryRequest(_message.Message):
    __slots__ = ("session_id", "slot")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    SLOT_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    slot: str
    def __init__(self, session_id: _Optional[str] = ..., slot: _Optional[str] = ...) -> None: ...

class ReadMemoryResponse(_message.Message):
    __slots__ = ("version", "content")
    VERSION_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    version: str
    content: str
    def __init__(self, version: _Optional[str] = ..., content: _Optional[str] = ...) -> None: ...

class WriteMemoryRequest(_message.Message):
    __slots__ = ("session_id", "slot", "content", "expected_version")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    SLOT_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    EXPECTED_VERSION_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    slot: str
    content: str
    expected_version: str
    def __init__(self, session_id: _Optional[str] = ..., slot: _Optional[str] = ..., content: _Optional[str] = ..., expected_version: _Optional[str] = ...) -> None: ...

class WriteMemoryResponse(_message.Message):
    __slots__ = ("applied",)
    APPLIED_FIELD_NUMBER: _ClassVar[int]
    applied: bool
    def __init__(self, applied: _Optional[bool] = ...) -> None: ...
