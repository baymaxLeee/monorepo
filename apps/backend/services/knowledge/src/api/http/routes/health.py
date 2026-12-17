from collections.abc import Awaitable, Callable

from fastapi import APIRouter, Response, status


def routes(ping: Callable[[], Awaitable[None]]) -> APIRouter:
    router = APIRouter(tags=["meta"])

    @router.get("/livez")
    async def livez() -> dict[str, str]:
        return {"status": "ok"}

    async def _readiness(response: Response) -> dict[str, str]:
        try:
            await ping()
        except Exception:
            response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
            return {"status": "degraded", "postgres": "down"}
        return {"status": "ok", "postgres": "up"}

    @router.get("/readyz")
    async def readyz(response: Response) -> dict[str, str]:
        return await _readiness(response)

    @router.get("/healthz")
    async def healthz(response: Response) -> dict[str, str]:
        return await _readiness(response)

    return router
