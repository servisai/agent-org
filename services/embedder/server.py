"""HTTP microservice for local query embeddings and g-brain lesson re-indexing."""

from fastapi import FastAPI
from pydantic import BaseModel

from embedder import embed_texts, index_lessons

app = FastAPI(title="g-brain-embedder", version="0.1.0")


class EmbedRequest(BaseModel):
    texts: list[str]


class ReindexRequest(BaseModel):
    department: str | None = None


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/embed")
def embed(req: EmbedRequest) -> dict[str, list[list[float]]]:
    return {"embeddings": embed_texts(req.texts)}


@app.post("/reindex")
def reindex(req: ReindexRequest) -> dict[str, int]:
    return index_lessons(department=req.department)
