#!/usr/bin/env bash
set -euo pipefail

NAME="${1:?Usage: new-service.sh <name>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SVC_DIR="$ROOT/apps/backend/services/$NAME"

if [[ ! "$NAME" =~ ^[a-z][a-z0-9-]*$ ]]; then
  echo "✗ name must be a lowercase service slug" >&2
  exit 1
fi

if [ -d "$SVC_DIR" ]; then
  echo "✗ already exists: $SVC_DIR" >&2
  exit 1
fi

echo "→ Scaffolding unregistered Python service: $NAME"
mkdir -p "$SVC_DIR"/src/{bootstrap,api/http/routes,application/contracts,infrastructure}
touch \
  "$SVC_DIR/src/bootstrap/__init__.py" \
  "$SVC_DIR/src/api/__init__.py" \
  "$SVC_DIR/src/api/http/__init__.py" \
  "$SVC_DIR/src/api/http/routes/__init__.py" \
  "$SVC_DIR/src/application/__init__.py" \
  "$SVC_DIR/src/application/contracts/__init__.py" \
  "$SVC_DIR/src/infrastructure/__init__.py"

cat > "$SVC_DIR/pyproject.toml" <<EOF
[project]
name = "$NAME"
version = "0.1.0"
requires-python = ">=3.14.5,<3.15"
dependencies = [
    "fastapi>=0.115",
    "uvicorn[standard]>=0.30",
    "pydantic>=2.7",
    "pydantic-settings>=2.7",
]

[tool.uv]
package = false

[tool.mypy]
mypy_path = "src"
explicit_package_bases = true
files = ["src"]

[tool.pytest.ini_options]
pythonpath = ["src"]
testpaths = ["src"]
asyncio_mode = "auto"
addopts = "--strict-config --strict-markers"
EOF

cat > "$SVC_DIR/AGENTS.md" <<EOF
# $NAME 服务

从[服务入口](src/main.py)追到路由装配。当前只有健康检查。
接入业务时将本段替换为本服务的数据归属、调用边界与最容易破坏的约束，链接对应决策。

运行 \`just test backend/$NAME\`，加入业务成功和拒绝路径。
EOF

cat > "$SVC_DIR/src/bootstrap/server.py" <<EOF
from api.http.routes import health
from fastapi import FastAPI


def create_app() -> FastAPI:
    app = FastAPI(title="$NAME service", version="0.1.0")
    app.include_router(health.router)
    return app
EOF

cat > "$SVC_DIR/src/main.py" <<'EOF'
from bootstrap.server import create_app

app = create_app()
EOF

cat > "$SVC_DIR/src/gen_openapi.py" <<'EOF'
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from main import app

json.dump(app.openapi(), sys.stdout, indent=2, ensure_ascii=False)
sys.stdout.write("\n")
EOF

cat > "$SVC_DIR/src/api/http/routes/health.py" <<'EOF'
from fastapi import APIRouter

router = APIRouter(tags=["meta"])


@router.get("/livez")
async def livez() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/readyz")
async def readyz() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}
EOF

cat > "$SVC_DIR/src/api/http/routes/test_health.py" <<'EOF'
import httpx

from main import create_app


async def test_health_routes_are_available() -> None:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app()), base_url="http://test") as client:
        for path in ("/livez", "/readyz", "/healthz"):
            response = await client.get(path)
            assert response.status_code == 200
            assert response.json() == {"status": "ok"}
EOF

echo "✓ Created $SVC_DIR"
echo
echo "The scaffold is intentionally not registered: port, publicity, bindings, and data ownership are architecture decisions."
echo "Next: follow .agents/playbooks/new-microservice.md and update services.yaml first."
echo "Root just lint will reject the unregistered directory until composition is complete."
