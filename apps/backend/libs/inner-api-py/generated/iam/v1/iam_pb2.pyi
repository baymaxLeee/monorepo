from common.v1 import context_pb2 as _context_pb2
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ResolveWorkspaceRoleRequest(_message.Message):
    __slots__ = ("actor",)
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    actor: _context_pb2.ActorContext
    def __init__(self, actor: _Optional[_Union[_context_pb2.ActorContext, _Mapping]] = ...) -> None: ...

class ResolveWorkspaceRoleResponse(_message.Message):
    __slots__ = ("workspace_role",)
    WORKSPACE_ROLE_FIELD_NUMBER: _ClassVar[int]
    workspace_role: str
    def __init__(self, workspace_role: _Optional[str] = ...) -> None: ...
