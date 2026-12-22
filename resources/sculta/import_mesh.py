"""Executed by UnrealAgentLink in a private globals dictionary."""
import hashlib
import json
import os
import unreal as u

assets = u.EditorAssetLibrary
tag = 'UnrealBoxSculta'


def snapshot(mesh):
    bounds = mesh.get_bounding_box()
    lo = bounds.min.to_tuple()
    hi = bounds.max.to_tuple()
    return {
        'asset_path': mesh.get_path_name(),
        'size_cm': [round(b - a, 4) for a, b in zip(lo, hi)],
        'bounds_min_cm': list(lo),
        'sections': mesh.get_num_sections(0),
        'materials': [
            {'slot': str(slot.material_slot_name),
             'asset': slot.material_interface.get_path_name() if slot.material_interface else None}
            for slot in mesh.static_materials
        ]
    }


def readback(mesh, state, status):
    actual = snapshot(mesh)
    stored = assets.get_metadata_tag(mesh, tag)
    if not stored or json.loads(stored) != state:
        raise RuntimeError('Sculta metadata missing after save')
    return dict(actual, status=status, saved=True, revision=state['revision'])


def import_model(data):
    project = u.Paths.convert_relative_path_to_full(u.Paths.project_dir())
    if not os.path.samefile(project, data['project']):
        raise RuntimeError('Sculta: connected editor is not the target project')
    with open(data['path'], 'rb') as source:
        if hashlib.sha256(source.read()).hexdigest() != data['hash']:
            raise RuntimeError('Sculta: GLB changed before import')
    destination = '/Game/UnrealBox/Sculta/' + data['name']
    prefix = destination.lower() + '/'
    if any(p.get_path_name().lower().startswith(prefix)
           for p in u.EditorLoadingAndSavingUtils.get_dirty_content_packages()):
        raise RuntimeError('Unsaved changes in ' + destination + '. Review them before import.')
    paths = list(assets.list_assets(destination, True, False)) if assets.does_directory_exist(destination) else []
    existing = None
    previous = None
    overrides = {}
    for path in paths:
        item = assets.load_asset(path)
        if isinstance(item, u.StaticMesh):
            marker = assets.get_metadata_tag(item, tag)
            if existing or not marker:
                raise RuntimeError('Unmanaged mesh in ' + destination + '. Use another model name.')
            existing = item
            previous = json.loads(marker)
    if paths:
        if (not previous or previous['name'] != data['name'] or previous['local'] != data['local']
                or previous['target'] != existing.get_path_name()
                or not set(paths).issubset(previous['owned'])):
            raise RuntimeError('Sculta folder contains unrelated assets. Use another model name.')
        if previous['revision'] == data['revision'] and previous['hash'] == data['hash']:
            return readback(existing, previous, 'unchanged')
        if previous['revision'] >= data['revision']:
            raise RuntimeError('Sculta revision conflict. Read the latest model before editing.')
        slots = existing.static_materials
        overrides = {str(s.material_slot_name): s.material_interface for s in slots}
        if len(overrides) != len(slots):
            raise RuntimeError('Ambiguous material slot names. Review the mesh before updating.')

    task = u.AssetImportTask()
    task.automated = True
    task.save = False
    task.replace_existing = existing is not None
    task.filename = data['path']
    task.destination_path = destination
    u.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
    objects = task.get_objects() if hasattr(task, 'get_objects') else task.imported_object_paths
    imported = [assets.load_asset(x) if isinstance(x, str) else x for x in objects]
    meshes = [o for o in imported if isinstance(o, u.StaticMesh)]
    if len(meshes) != 1 or any(not o or not o.get_path_name().lower().startswith(prefix) for o in imported):
        raise RuntimeError('Expected one Sculta static mesh. Inspect unsaved imports in ' + destination)
    mesh = meshes[0]
    if existing and mesh.get_path_name() != previous['target']:
        raise RuntimeError('Unexpected reimport target. Inspect unsaved imports in ' + destination)
    actual = snapshot(mesh)
    if (not actual['sections'] or any(abs(a - b) > 0.1 for a, b in zip(actual['size_cm'], data['size']))
            or (data['pivot'] == 'base' and abs(actual['bounds_min_cm'][2]) > 0.1)):
        raise RuntimeError('Sculta size, geometry or origin mismatch. Inspect unsaved mesh: ' + str(actual))
    mesh.modify()
    applied = {}
    for i, slot in enumerate(mesh.static_materials):
        key = str(slot.material_slot_name)
        if key in overrides:
            mesh.set_material(i, overrides[key])
            applied[key] = overrides[key].get_path_name() if overrides[key] else None
    state = {k: data[k] for k in ('name', 'revision', 'local', 'hash')}
    state['target'] = mesh.get_path_name()
    state['owned'] = sorted(set(paths).union(o.get_path_name() for o in imported))
    assets.set_metadata_tag(mesh, tag, json.dumps(state))
    for item in [o for o in imported if o != mesh] + [mesh]:
        if not assets.save_loaded_asset(item, False):
            raise RuntimeError('Partial Sculta import. Could not save ' + item.get_path_name())
    result = readback(assets.load_asset(state['target']), state, 'updated' if existing else 'created')
    if any(row['slot'] in applied and row['asset'] != applied[row['slot']] for row in result['materials']):
        raise RuntimeError('Sculta mesh was saved but material verification failed: ' + str(result))
    result['removed_slots'] = sorted(set(overrides) - set(applied))
    return result


receipt = import_model(json.loads(request))
