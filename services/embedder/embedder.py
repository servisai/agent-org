"""Local embedding and g-brain lessons/ indexer using fastembed (ONNX, no PyTorch)."""

import hashlib
import os
from pathlib import Path
from typing import Iterable

import psycopg
from fastembed import TextEmbedding

MODEL_NAME = os.getenv("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5")
DATABASE_URL = os.getenv(
    "DATABASE_URL", "postgresql://agentorg:agentorg_dev_password@localhost:5432/gbrain"
)
G_BRAIN_DIR = Path(
    os.getenv("G_BRAIN_DIR", Path(__file__).resolve().parents[2] / "g-brain")
)

_model: TextEmbedding | None = None


def get_model() -> TextEmbedding:
    """Lazily initialize the local ONNX embedding model."""
    global _model
    if _model is None:
        _model = TextEmbedding(model_name=MODEL_NAME)
    return _model


def embed_texts(texts: Iterable[str]) -> list[list[float]]:
    """Compute 384-dim embeddings locally."""
    text_list = list(texts)
    if not text_list:
        return []
    return [vec.tolist() for vec in get_model().embed(text_list)]


def extract_title(markdown: str, fallback: str) -> str:
    for line in markdown.splitlines():
        stripped = line.strip()
        if stripped.startswith("# "):
            return stripped[2:].strip()
    return fallback


def index_lessons(department: str | None = None) -> dict[str, int]:
    """Scan g-brain/departments/*/lessons/*.md and upsert changed files into pgvector."""
    depts_dir = G_BRAIN_DIR / "departments"
    if not depts_dir.exists():
        return {"scanned": 0, "indexed": 0, "skipped": 0}

    target_dirs = (
        [depts_dir / department]
        if department
        else [p for p in depts_dir.iterdir() if p.is_dir()]
    )

    scanned = 0
    indexed = 0
    skipped = 0

    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor() as cur:
            for dept_dir in target_dirs:
                lessons_dir = dept_dir / "lessons"
                if not lessons_dir.exists():
                    continue
                dept_name = dept_dir.name

                for md_file in sorted(lessons_dir.glob("*.md")):
                    scanned += 1
                    content = md_file.read_text(encoding="utf-8").strip()
                    if not content:
                        skipped += 1
                        continue

                    rel_path = str(md_file.relative_to(G_BRAIN_DIR))
                    content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()

                    cur.execute(
                        "SELECT content_hash FROM brain_lessons WHERE file_path = %s",
                        (rel_path,),
                    )
                    row = cur.fetchone()
                    if row and row[0] == content_hash:
                        skipped += 1
                        continue

                    title = extract_title(content, md_file.stem)
                    vector = embed_texts([content])[0]
                    vector_literal = "[" + ",".join(f"{v:.6f}" for v in vector) + "]"

                    cur.execute(
                        """
                        INSERT INTO brain_lessons (department, file_path, content_hash, title, content, embedding)
                        VALUES (%s, %s, %s, %s, %s, %s::vector)
                        ON CONFLICT (file_path) DO UPDATE SET
                            content_hash = EXCLUDED.content_hash,
                            title = EXCLUDED.title,
                            content = EXCLUDED.content,
                            embedding = EXCLUDED.embedding,
                            updated_at = NOW()
                        """,
                        (dept_name, rel_path, content_hash, title, content, vector_literal),
                    )
                    indexed += 1
        conn.commit()

    return {"scanned": scanned, "indexed": indexed, "skipped": skipped}


if __name__ == "__main__":
    stats = index_lessons()
    print(f"g-brain index complete: {stats}")
