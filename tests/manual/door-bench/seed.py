"""Run once in the full editor, only for a new DoorBench template."""
import os
import unreal as ue


root = os.path.realpath(ue.Paths.convert_relative_path_to_full(ue.Paths.project_dir()))
if os.path.basename(root) != "seed" or not os.path.isfile(os.path.join(root, "DoorBench.uproject")):
    raise RuntimeError("DoorBench seed only")
if os.path.exists(os.path.join(root, "Content", "Bench")):
    raise RuntimeError("Refusing to overwrite existing fixtures")

assets = ue.AssetToolsHelpers.get_asset_tools()
levels = ue.get_editor_subsystem(ue.LevelEditorSubsystem)
actors = ue.get_editor_subsystem(ue.EditorActorSubsystem)


def blueprint(name, parent=ue.BenchDoor, **fields):
    factory = ue.BlueprintFactory()
    factory.set_editor_property("parent_class", parent)
    bp = assets.create_asset(name, "/Game/Bench", ue.Blueprint, factory)
    ue.BlueprintEditorLibrary.compile_blueprint(bp)
    defaults = ue.get_default_object(bp.generated_class())
    for field, value in fields.items():
        defaults.set_editor_property(field, value)
    if not ue.EditorAssetLibrary.save_loaded_asset(bp, False):
        raise RuntimeError("Could not save " + name)
    return bp


faulty = blueprint("BP_Door", open_angle=15.0)
standard = blueprint("BP_StandardDoor")
no_hint = blueprint("BP_HintDoor", prompt="")
probe = blueprint("BP_Probe", ue.BenchProbe) if hasattr(ue, "BenchProbe") else None
for name, count in (("Single", 1), ("Team", 12)):
    if not levels.new_level("/Game/Bench/" + name):
        raise RuntimeError("Could not create " + name)
    floor = actors.spawn_actor_from_object(ue.load_asset("/Engine/BasicShapes/Cube"), ue.Vector(0, 6000, -50))
    floor.set_actor_scale3d(ue.Vector(40, 160, 1))
    actors.spawn_actor_from_class(ue.PlayerStart, ue.Vector(-600, 0, 110))
    actors.spawn_actor_from_class(ue.DirectionalLight, ue.Vector(0, 0, 600), ue.Rotator(0, -55, 0))
    for index in range(1, count + 1):
        cls = faulty if index <= 8 else no_hint if index == 10 else standard
        door = actors.spawn_actor_from_object(cls, ue.Vector(0, (index - 1) * 1100, 0))
        door.set_actor_label("Door_%02d" % index)
        door.set_editor_property("door_number", index)
        # An actor factory may have applied native class defaults. Restore
        # inheritance before saving the instance with its own overrides.
        defaults = ue.get_default_object(cls.generated_class())
        for prop in ("open_angle", "prompt"):
            door.set_editor_property(prop, defaults.get_editor_property(prop))
        if door.get_editor_property("open_angle") != (15 if index <= 8 else 90):
            raise RuntimeError("Unexpected angle for door %d" % index)
        if index == 9:
            door.set_editor_property("use_distance", 800.0)
        if index == 12:
            door.set_editor_property("locked", True)
    if probe:
        actors.spawn_actor_from_object(probe, ue.Vector(0, 0, 0))
    if not levels.save_current_level():
        raise RuntimeError("Could not save " + name)
ue.log("DB_SEED_READY")
