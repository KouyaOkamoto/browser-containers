import sqlite3
from contextlib import closing

from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()
DATABASE = "/data/notes.db"


class Note(BaseModel):
    text: str


def connect():
    db = sqlite3.connect(DATABASE)
    db.execute("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT)")
    return closing(db)


@app.get("/notes")
def list_notes():
    with connect() as db:
        return [{"id": id, "text": text} for id, text in db.execute("SELECT id, text FROM notes")]


@app.post("/notes", status_code=201)
def add_note(note: Note):
    with connect() as db, db:
        cursor = db.execute("INSERT INTO notes (text) VALUES (?)", (note.text,))
        return {"id": cursor.lastrowid, "text": note.text}
