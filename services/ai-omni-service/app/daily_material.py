"""Context, cache identity, and text normalization for daily practice."""

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass
from datetime import date as calendar_date


def digest(value):
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True).encode()
    return hashlib.sha256(encoded).hexdigest()[:24]


def clean_text(text):
    if not isinstance(text, str):
        return ""
    text = re.sub(r"\[(?:MAGIC_SENTENCE|TASK_[A-Z_]+|DAILY_QA_PASSED)(?:[^\]\n]*)\]", "", text)
    text = re.sub(r"^\s*(?:[-*•]+\s+|\d+[.)、]\s*)", "", text)
    text = re.sub(r"[【】《》〈〉<>＜＞]", "", text)
    return re.sub(r"\s+", " ", text.replace("—", " ")).strip()


def normalized(text):
    return "".join(
        char for char in unicodedata.normalize("NFKC", text).casefold() if char.isalnum()
    )


def _task_snapshot(task):
    if isinstance(task, str):
        return {"text": task}
    if not isinstance(task, dict):
        return {}
    return {
        "text": task.get("text") or task.get("description") or task.get("title") or "",
        **{field: task.get(field) for field in ("id", "status", "score", "scoring_generation")},
    }


@dataclass(frozen=True)
class PracticeContext:
    user_id: str
    goal_id: str
    language: str
    native_language: str
    level: str
    scenario: str
    prompt: str
    revision: str

    @classmethod
    def from_user(cls, user, date, scenario=None, variant=0):
        goal = user.get("active_goal") or {}
        if goal and not goal.get("id"):
            raise ValueError("invalid_active_goal")
        language = goal.get("target_language") or user.get("target_language") or "English"
        native_language = user.get("native_language") or "Chinese"
        level = goal.get("target_level") or "Intermediate"
        scenes = []
        for item in goal.get("scenarios") or []:
            tasks = [_task_snapshot(task) for task in item.get("tasks") or []]
            scenes.append((str(item.get("title") or ""), [task for task in tasks if task.get("text")]))
        matched = next((item for item in scenes if item[0] == scenario), None)
        pending = [item for item in scenes if any(task.get("status") != "completed" for task in item[1])]
        review = [item for item in scenes if item[0]]
        chosen = matched
        if not chosen and pending:
            chosen = pending[0]
        if not chosen and review:
            offset = int(digest([user.get("id"), goal.get("id")]), 16)
            rotation = offset + calendar_date.fromisoformat(date).toordinal() + variant
            chosen = review[rotation % len(review)]
        title, tasks = chosen or ("", [])
        task = next((item for item in tasks if item.get("status") != "completed"), None)
        task = task or (tasks[-1] if tasks else {})
        if goal and not title and not (goal.get("description") or goal.get("type") or goal.get("goal_type")):
            raise ValueError("active_goal_has_no_practice_context")
        context = {
            "scenario": title[:160],
            "task": str(task.get("text", ""))[:450],
            "task_status": task.get("status"),
            "task_score": task.get("score"),
            "target_level": level,
            "current_proficiency": goal.get("current_proficiency"),
            "goal_type": str(goal.get("type") or goal.get("goal_type") or "")[:100],
            "goal_description": str(goal.get("description") or "")[:240],
            "interests": str(goal.get("interests") or "")[:100],
        }
        return cls(
            str(user["id"]), str(goal.get("id") or "no-goal"), language,
            native_language, level, title,
            json.dumps(context, ensure_ascii=False),
            digest([language, native_language, context, task, scenes]),
        )

    def key(self, mode, date):
        return f"daily_material:v1:{mode}:{self.user_id}:{self.goal_id}:{date}:{self.revision}"
