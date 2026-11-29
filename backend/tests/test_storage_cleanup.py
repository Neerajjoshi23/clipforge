from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest

from clipforge.core.errors import AppError
from clipforge.services.storage_cleanup import PAGE_SIZE, project_prefix, purge_project_objects


def repository(handler):
    repo = Mock()
    repo.settings = SimpleNamespace(storage_bucket="clipforge-media")
    repo.request.side_effect = handler
    return repo


def test_recursive_paginated_cleanup_never_skips_compacted_pages_or_other_project():
    owner, project, other = uuid4(), uuid4(), uuid4()
    root = project_prefix(owner, project)
    foreign = project_prefix(owner, other) + "source.mp4"
    existing = {root + f"exports/job/{index:03d}.mp4" for index in range(PAGE_SIZE + 3)}
    existing.add(root + "source.mp4")
    existing.add(foreign)
    removed = []
    offsets = []

    def handler(method, path, *, json):
        if method == "DELETE":
            assert path == "/storage/v1/object/clipforge-media"
            for key in json["prefixes"]:
                assert key.startswith(root) and key != foreign
                existing.remove(key)
                removed.append(key)
            return httpx.Response(200, json=[])
        assert method == "POST"
        assert path == "/storage/v1/object/list/clipforge-media"
        prefix = json["prefix"] + "/"
        assert prefix.startswith(root)
        children = {}
        for key in existing:
            if key.startswith(prefix):
                rest = key[len(prefix):]
                name = rest.split("/", 1)[0]
                children[name] = {"name": name, "id": None if "/" in rest else "object-id"}
        entries = [children[name] for name in sorted(children)]
        offsets.append(json["offset"])
        return httpx.Response(200, json=entries[json["offset"]:json["offset"] + json["limit"]])

    repo = repository(handler)
    guard = Mock()
    assert purge_project_objects(repo, owner, project, guard) == PAGE_SIZE + 4
    assert PAGE_SIZE in offsets
    assert existing == {foreign}
    assert len(set(removed)) == len(removed)
    assert guard.call_count > 5


@pytest.mark.parametrize("name", ["../other", "..", "nested/file", "\\other", "\nunsafe"])
def test_unsafe_storage_listing_fails_closed(name):
    owner, project = uuid4(), uuid4()
    repo = repository(lambda *_args, **_kwargs: httpx.Response(200, json=[{"name": name, "id": "file"}]))
    with pytest.raises(AppError) as error:
        purge_project_objects(repo, owner, project, Mock())
    assert error.value.code == "deletion_cleanup_failed"
    assert all(call.args[0] != "DELETE" for call in repo.request.call_args_list)


def test_partial_storage_failure_is_explicit_not_success():
    owner, project = uuid4(), uuid4()

    def handler(method, _path, **_kwargs):
        if method == "DELETE":
            raise AppError("upstream_unavailable", "Supabase is unavailable.", 503, transient=True)
        return httpx.Response(200, json=[{"name": "source.mp4", "id": "file"}])

    repo = repository(handler)
    with pytest.raises(AppError) as error:
        purge_project_objects(repo, owner, project, Mock())
    assert error.value.code == "deletion_cleanup_failed"
    assert error.value.transient is True


def test_lease_loss_prevents_any_storage_delete():
    owner, project = uuid4(), uuid4()
    repo = repository(lambda *_args, **_kwargs: pytest.fail("No storage call after lease loss"))
    guard = Mock(side_effect=AppError("lease_lost", "Deletion lease expired.", 409))
    with pytest.raises(AppError) as error:
        purge_project_objects(repo, owner, project, guard)
    assert error.value.code == "lease_lost"


def test_late_object_is_removed_on_empty_verification_rescan():
    owner, project = uuid4(), uuid4()
    root = project_prefix(owner, project)
    listings = iter([
        [{"name": "source.mp4", "id": "first"}],
        [{"name": "source.mp4", "id": "late-arrival"}],
        [],
    ])
    deleted = []

    def handler(method, _path, *, json):
        if method == "POST":
            return httpx.Response(200, json=next(listings))
        deleted.extend(json["prefixes"])
        return httpx.Response(200, json=[])

    assert purge_project_objects(repository(handler), owner, project, Mock()) == 2
    assert deleted == [root + "source.mp4", root + "source.mp4"]


@pytest.mark.parametrize("entry", [
    {"name": "source.mp4"},
    {"name": "source.mp4", "id": None, "metadata": {"size": 40}},
    {"name": "source.mp4", "id": ""},
])
def test_malformed_file_cannot_be_misclassified_as_empty_folder(entry):
    repo = repository(lambda *_args, **_kwargs: httpx.Response(200, json=[entry]))
    with pytest.raises(AppError) as error:
        purge_project_objects(repo, uuid4(), uuid4(), Mock())
    assert error.value.code == "deletion_cleanup_failed"
    assert all(call.args[0] != "DELETE" for call in repo.request.call_args_list)


def test_continuously_changing_storage_never_returns_success():
    def handler(method, _path, **_kwargs):
        return httpx.Response(
            200, json=[{"name": "source.mp4", "id": "new-object"}] if method == "POST" else [],
        )

    with pytest.raises(AppError) as error:
        purge_project_objects(repository(handler), uuid4(), uuid4(), Mock())
    assert error.value.code == "deletion_cleanup_failed"
    assert "still changing" in error.value.message
