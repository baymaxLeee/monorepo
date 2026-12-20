from common.v1 import context_pb2 as _context_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ProviderKind(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    PROVIDER_KIND_UNSPECIFIED: _ClassVar[ProviderKind]
    PROVIDER_KIND_CHAT: _ClassVar[ProviderKind]
    PROVIDER_KIND_IMAGE: _ClassVar[ProviderKind]
    PROVIDER_KIND_VIDEO: _ClassVar[ProviderKind]
    PROVIDER_KIND_EMBEDDING: _ClassVar[ProviderKind]
    PROVIDER_KIND_RERANK: _ClassVar[ProviderKind]

class PricingUnit(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    PRICING_UNIT_UNSPECIFIED: _ClassVar[PricingUnit]
    PRICING_UNIT_GENERATED_ITEM: _ClassVar[PricingUnit]
    PRICING_UNIT_GENERATED_SECOND: _ClassVar[PricingUnit]
PROVIDER_KIND_UNSPECIFIED: ProviderKind
PROVIDER_KIND_CHAT: ProviderKind
PROVIDER_KIND_IMAGE: ProviderKind
PROVIDER_KIND_VIDEO: ProviderKind
PROVIDER_KIND_EMBEDDING: ProviderKind
PROVIDER_KIND_RERANK: ProviderKind
PRICING_UNIT_UNSPECIFIED: PricingUnit
PRICING_UNIT_GENERATED_ITEM: PricingUnit
PRICING_UNIT_GENERATED_SECOND: PricingUnit

class ProviderPricing(_message.Message):
    __slots__ = ("currency", "unit", "unit_price_micros")
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    UNIT_FIELD_NUMBER: _ClassVar[int]
    UNIT_PRICE_MICROS_FIELD_NUMBER: _ClassVar[int]
    currency: str
    unit: PricingUnit
    unit_price_micros: int
    def __init__(self, currency: _Optional[str] = ..., unit: _Optional[_Union[PricingUnit, str]] = ..., unit_price_micros: _Optional[int] = ...) -> None: ...

class ProviderCatalogItem(_message.Message):
    __slots__ = ("id", "model", "provider_kind", "pricing", "is_default", "is_enabled", "max_output_tokens")
    ID_FIELD_NUMBER: _ClassVar[int]
    MODEL_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_KIND_FIELD_NUMBER: _ClassVar[int]
    PRICING_FIELD_NUMBER: _ClassVar[int]
    IS_DEFAULT_FIELD_NUMBER: _ClassVar[int]
    IS_ENABLED_FIELD_NUMBER: _ClassVar[int]
    MAX_OUTPUT_TOKENS_FIELD_NUMBER: _ClassVar[int]
    id: str
    model: str
    provider_kind: ProviderKind
    pricing: ProviderPricing
    is_default: bool
    is_enabled: bool
    max_output_tokens: int
    def __init__(self, id: _Optional[str] = ..., model: _Optional[str] = ..., provider_kind: _Optional[_Union[ProviderKind, str]] = ..., pricing: _Optional[_Union[ProviderPricing, _Mapping]] = ..., is_default: _Optional[bool] = ..., is_enabled: _Optional[bool] = ..., max_output_tokens: _Optional[int] = ...) -> None: ...

class ProviderCapability(_message.Message):
    __slots__ = ("id", "model", "provider_kind", "gateway_base_url", "access_token", "pricing", "context_window", "max_output_tokens", "supports_image_input", "is_default", "is_enabled")
    ID_FIELD_NUMBER: _ClassVar[int]
    MODEL_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_KIND_FIELD_NUMBER: _ClassVar[int]
    GATEWAY_BASE_URL_FIELD_NUMBER: _ClassVar[int]
    ACCESS_TOKEN_FIELD_NUMBER: _ClassVar[int]
    PRICING_FIELD_NUMBER: _ClassVar[int]
    CONTEXT_WINDOW_FIELD_NUMBER: _ClassVar[int]
    MAX_OUTPUT_TOKENS_FIELD_NUMBER: _ClassVar[int]
    SUPPORTS_IMAGE_INPUT_FIELD_NUMBER: _ClassVar[int]
    IS_DEFAULT_FIELD_NUMBER: _ClassVar[int]
    IS_ENABLED_FIELD_NUMBER: _ClassVar[int]
    id: str
    model: str
    provider_kind: ProviderKind
    gateway_base_url: str
    access_token: str
    pricing: ProviderPricing
    context_window: int
    max_output_tokens: int
    supports_image_input: bool
    is_default: bool
    is_enabled: bool
    def __init__(self, id: _Optional[str] = ..., model: _Optional[str] = ..., provider_kind: _Optional[_Union[ProviderKind, str]] = ..., gateway_base_url: _Optional[str] = ..., access_token: _Optional[str] = ..., pricing: _Optional[_Union[ProviderPricing, _Mapping]] = ..., context_window: _Optional[int] = ..., max_output_tokens: _Optional[int] = ..., supports_image_input: _Optional[bool] = ..., is_default: _Optional[bool] = ..., is_enabled: _Optional[bool] = ...) -> None: ...

class IssueProviderCapabilityRequest(_message.Message):
    __slots__ = ("actor", "provider_id", "kind", "product_key", "audience", "media_task_management")
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    PRODUCT_KEY_FIELD_NUMBER: _ClassVar[int]
    AUDIENCE_FIELD_NUMBER: _ClassVar[int]
    MEDIA_TASK_MANAGEMENT_FIELD_NUMBER: _ClassVar[int]
    actor: _context_pb2.ActorContext
    provider_id: str
    kind: ProviderKind
    product_key: str
    audience: str
    media_task_management: bool
    def __init__(self, actor: _Optional[_Union[_context_pb2.ActorContext, _Mapping]] = ..., provider_id: _Optional[str] = ..., kind: _Optional[_Union[ProviderKind, str]] = ..., product_key: _Optional[str] = ..., audience: _Optional[str] = ..., media_task_management: _Optional[bool] = ...) -> None: ...

class ResolveToolGrantRequest(_message.Message):
    __slots__ = ("grant",)
    GRANT_FIELD_NUMBER: _ClassVar[int]
    grant: str
    def __init__(self, grant: _Optional[str] = ...) -> None: ...

class ResolveToolGrantResponse(_message.Message):
    __slots__ = ("user_id", "tenant_id", "workspace_id")
    USER_ID_FIELD_NUMBER: _ClassVar[int]
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_ID_FIELD_NUMBER: _ClassVar[int]
    user_id: str
    tenant_id: str
    workspace_id: str
    def __init__(self, user_id: _Optional[str] = ..., tenant_id: _Optional[str] = ..., workspace_id: _Optional[str] = ...) -> None: ...

class IssueProviderCapabilityResponse(_message.Message):
    __slots__ = ("provider", "tool_grant")
    PROVIDER_FIELD_NUMBER: _ClassVar[int]
    TOOL_GRANT_FIELD_NUMBER: _ClassVar[int]
    provider: ProviderCapability
    tool_grant: str
    def __init__(self, provider: _Optional[_Union[ProviderCapability, _Mapping]] = ..., tool_grant: _Optional[str] = ...) -> None: ...

class ListProviderCapabilitiesRequest(_message.Message):
    __slots__ = ("actor", "kinds", "product_key", "audience")
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    KINDS_FIELD_NUMBER: _ClassVar[int]
    PRODUCT_KEY_FIELD_NUMBER: _ClassVar[int]
    AUDIENCE_FIELD_NUMBER: _ClassVar[int]
    actor: _context_pb2.ActorContext
    kinds: _containers.RepeatedScalarFieldContainer[ProviderKind]
    product_key: str
    audience: str
    def __init__(self, actor: _Optional[_Union[_context_pb2.ActorContext, _Mapping]] = ..., kinds: _Optional[_Iterable[_Union[ProviderKind, str]]] = ..., product_key: _Optional[str] = ..., audience: _Optional[str] = ...) -> None: ...

class ListProviderCapabilitiesResponse(_message.Message):
    __slots__ = ("providers",)
    PROVIDERS_FIELD_NUMBER: _ClassVar[int]
    providers: _containers.RepeatedCompositeFieldContainer[ProviderCapability]
    def __init__(self, providers: _Optional[_Iterable[_Union[ProviderCapability, _Mapping]]] = ...) -> None: ...

class ListProviderCatalogRequest(_message.Message):
    __slots__ = ("actor",)
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    actor: _context_pb2.ActorContext
    def __init__(self, actor: _Optional[_Union[_context_pb2.ActorContext, _Mapping]] = ...) -> None: ...

class ListProviderCatalogResponse(_message.Message):
    __slots__ = ("providers",)
    PROVIDERS_FIELD_NUMBER: _ClassVar[int]
    providers: _containers.RepeatedCompositeFieldContainer[ProviderCatalogItem]
    def __init__(self, providers: _Optional[_Iterable[_Union[ProviderCatalogItem, _Mapping]]] = ...) -> None: ...
