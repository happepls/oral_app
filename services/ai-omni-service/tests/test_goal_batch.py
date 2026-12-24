import asyncio
import json
import os
import sys
from unittest.mock import AsyncMock, Mock

import pytest
sys.path.insert(0, os.path.dirname(__file__))
import _omni_stubs

main = _omni_stubs.load_main()


def batch(start, end):
    return [{"title": f"Scene {i}", "tasks": ["a", "b", "c"]} for i in range(start, end)]


def stub(monkeypatch, *batches):
    monkeypatch.setenv("NO_PROXY", "*")
    monkeypatch.setenv("no_proxy", "*")
    responses = []
    for items in batches:
        response = Mock()
        content = json.dumps({"scenarios": items})
        response.json.return_value = {"choices": [{"message": {"content": content}}]}
        responses.append(response)
    post = AsyncMock(side_effect=responses)
    monkeypatch.setattr(main.httpx.AsyncClient, "post", post)
    monkeypatch.setattr(main, "QWEN_TEXT_MODEL", "qwen3.8-flash")
    return post


@pytest.mark.parametrize("count", [10, 12])
def test_single_request(monkeypatch, count):
    post = stub(monkeypatch, batch(0, count))
    assert asyncio.run(main.generate_scenarios({}))["data"]["scenarios"] == batch(0, 10)
    post.assert_awaited_once()
    assert post.call_args.kwargs["json"]["enable_thinking"] is False


def test_one_valid_scene_is_preserved(monkeypatch):
    invalid = [{"title": " SCENE  0 ", "tasks": ["a", "b", "c"]},
               {"title": "bad", "tasks": ["a", "b", " "]}, None]
    post = stub(monkeypatch, batch(0, 1) + invalid, batch(0, 10))
    assert asyncio.run(main.generate_scenarios({}))["data"]["scenarios"] == batch(0, 10)
    prompt = post.call_args.kwargs["json"]["messages"][0]["content"]
    assert "只补充9个" in prompt and "Scene 0" in prompt


def test_never_returns_partial_success(monkeypatch):
    post = stub(monkeypatch, batch(0, 1), batch(0, 1))
    with pytest.raises(main.HTTPException) as error:
        asyncio.run(main.generate_scenarios({}))
    assert error.value.status_code == 500
    assert post.await_count == 2
