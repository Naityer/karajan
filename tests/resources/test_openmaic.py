from app.domain.models import ResourceKind
from app.resources.resource_installer import SkillRepositoryManager
from app.resources.resource_intelligence import ResourceRankingEngine
from app.resources.resource_library import ResourceStore, seed_resource_library
from app.resources.resource_taxonomy import classify_resource
from app.resources.skill_matching import AvailableSkill, select_skills
from app.resources.skills_catalog import list_skills

DOCENCIA = "Preparar una clase interactiva con simulaciones didácticas y un cuestionario"
BACKEND = "Auditar dependencias de una API Python"


def test_openmaic_catalog_and_context():
    entries = [s for s in list_skills() if s.name == "openmaic"]
    assert len(entries) == 1
    assert entries[0].repo_url == "https://github.com/THU-MAIC/OpenMAIC"
    catalog = [AvailableSkill(entries[0].name, entries[0].description, frozenset(), frozenset())]
    assert select_skills(DOCENCIA, catalog) == ["openmaic"]
    assert select_skills(BACKEND, catalog) == []


def test_openmaic_seed_recommendation_and_selective_install(tmp_path):
    store = ResourceStore(tmp_path / "resources.db")
    seed_resource_library(store, tmp_path / "absent")
    item = store.get_by_slug("openmaic", ResourceKind.SKILL)
    store.set_visibility(item.id, ["private-agent"])
    seed_resource_library(store, tmp_path / "absent")
    item = store.get_by_slug("openmaic", ResourceKind.SKILL)
    resources = store.list_all_resources()
    assert item.visible_agent_ids == ["private-agent"]
    assert item.metadata["skill_path"] == "skills/openmaic"
    assert classify_resource(item).id == "rgrp_knowledge_documents"
    assert len([r for r in resources if r.slug == "openmaic"]) == 1
    # La ruta de Modern Web Guidance sale ahora del mismo catálogo.
    assert store.get_by_slug("modern-web-guidance", ResourceKind.SKILL).metadata["skill_path"] == "skills/modern-web-guidance"

    engine = ResourceRankingEngine()
    assert engine.recommend(DOCENCIA, resources, limit=3).recommendations[0].resource.slug == "openmaic"
    assert "openmaic" not in {r.resource.slug for r in engine.recommend(BACKEND, resources, limit=3).recommendations}

    root = tmp_path / "repo"
    for name in ("openmaic", "agent-runtime/fact-check"):
        folder = root / "skills" / name
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(f"---\nname: {name}\n---\n", encoding="utf-8")
    target = tmp_path / "agents"
    result = SkillRepositoryManager(store, target_roots={"codex": target}).install_from_directory(item, root, targets=["codex"])
    assert result.status == "succeeded"
    assert [p.name for p in target.iterdir()] == ["openmaic"]
