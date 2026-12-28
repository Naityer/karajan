# Reglas para agentes: KARAJAN

Router de tareas para agentes de IA: un servicio que corre en un servidor y se maneja por terminal. Tiene dos partes: el servidor Python (`app/`) y el núcleo en TypeScript con la CLI `kj` (`atlas/`). La estructura completa está en `README.md` y el índice de la documentación en `docs/README.md`.

Necesita Python >= 3.12 y Node >= 22. Todas las órdenes se ejecutan desde la raíz del repositorio.

## Instalar

```bash
python -m venv .venv
.venv/bin/pip install -r requirements-dev.txt      # en Windows: .venv\Scripts\pip
npm ci --include=dev --prefix atlas
```

- `requirements.txt` basta para ejecutar; `requirements-dev.txt` añade pytest.
- `--include=dev` hace falta si `NODE_ENV=production`: sin él, npm no instala esbuild y fallan la compilación y las pruebas.
- La configuración local va en `.env` (plantilla: `.env.example`), que no se versiona.

## Arrancar

```bash
.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8001   # en Windows: .venv\Scripts\python
node atlas/build.mjs                                                     # genera dist-atlas/
node dist-atlas/kj.mjs --help
```

Comprobación: `GET /health` responde `"status":"ok"`.

## Probar

```bash
.venv/bin/python -m pytest -q                              # o solo una carpeta: tests/routing
node atlas/ejecutar-tests.mjs
atlas/node_modules/.bin/tsc --noEmit -p atlas/ui/tsconfig.json
```

En una copia recién clonada, pytest necesita dos cosas más:

- `data/active_config.json`, que no se versiona: cópialo de `data/production_baseline/active_config.json` si no existe.
- `duckdb`, dependencia opcional: sin ella fallan las pruebas de `tests/analytics/test_analytics_duckdb.py` (`pip install "duckdb>=1.0"`).

## Desplegar

```bash
docker compose -f deploy/docker-compose.yml up -d --build
```

Publica la API en el puerto 8001 y guarda los datos en `data/`. `KARAJAN_TOKEN` es obligatoria: el servicio no arranca sin ella. Detalles en `docs/referencia-api.md`. Despliega solo si la persona lo pide.

## Qué exige cuidado

- Sin `KARAJAN_TOKEN`, la API no pide autenticación para modificar datos: no la expongas fuera de `127.0.0.1`.
- Muchas operaciones de la API, de `kj` y del servidor MCP modifican datos, instalan skills o lanzan agentes. Pide confirmación antes de usarlas con datos reales.
- `data/` es estado de ejecución y no se versiona, salvo `data/production_baseline/`.
- `dist-atlas/` se genera: no lo edites a mano.
- No escribas rutas absolutas de una máquina: usa rutas relativas o variables de entorno.

## Convenciones

- Documentación, comentarios y mensajes de commit en español.
- Cada cambio va en su propia rama y worktree, salidos de `develop`.
- Si cambias `atlas/src/componentes.ts` o `atlas/src/fichas-componentes.ts`, regenera la fixture de la ventana con `node atlas/ui/dev/regenerar-fixture.mjs`.
