# Imagen headless para exponer la API de KARAJAN (recomendador + biblioteca
# Inspiration) en modo servidor. Basta con las dependencias del modo standalone.
FROM python:3.12-slim

WORKDIR /app

COPY requirements-linux.lock ./
RUN pip install --no-cache-dir -r requirements-linux.lock

COPY app/ ./app/
COPY dashboard/ ./dashboard/
COPY pyproject.toml ./

EXPOSE 8001

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001"]
