"""Bind the pinned Open WebUI's private Models connection to its StackHub session."""

import hashlib
import json
import os
import re
from contextvars import ContextVar
from pathlib import Path
from urllib.parse import urlsplit


def is_private_models_url(url):
    private = urlsplit(os.environ['STACKHUB_PRIVATE_MODELS_URL'])
    target = urlsplit(url)
    return (target.scheme, target.netloc) == (private.scheme, private.netloc) and (
        target.path == private.path or target.path.startswith(private.path + '/')
    )


def model_headers(request, url, user):
    if not is_private_models_url(url):
        return None

    from fastapi import HTTPException

    if request is None or user is None:
        raise HTTPException(401, 'A StackHub user session is required for Models.')
    issuer = request.headers.get('x-stackhub-issuer', '')
    subject = request.headers.get('x-stackhub-subject', '')
    cookie_name = '__Host-stackhub_session'
    session = request.cookies.get(cookie_name, '')
    if issuer != os.environ['STACKHUB_MODELS_ISSUER'] or not re.fullmatch(r'user_[A-Za-z0-9]{1,128}', subject):
        raise HTTPException(401, 'A StackHub user session is required for Models.')
    identity = json.dumps([issuer, subject], separators=(',', ':')).encode()
    address = hashlib.sha256(identity).hexdigest() + '@stackhub.local'
    if user.email.lower() != address or not re.fullmatch(r'[A-Za-z0-9_-]{43}', session):
        raise HTTPException(403, 'The Open WebUI and StackHub sessions do not match.')
    key = Path(os.environ['STACKHUB_MODELS_KEY_FILE']).read_text().strip()
    if not re.fullmatch(r'[A-Za-z0-9_-]{43}', key):
        raise HTTPException(503, 'The private Models connection is unavailable.')
    return {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
        'X-StackHub-Models-Issuer': issuer,
        'X-StackHub-Models-Subject': subject,
    }, {cookie_name: session}


def tag_model(model, url, user):
    model.pop('_stackhub_private_owner', None)
    if user is not None and is_private_models_url(url):
        model['_stackhub_private_owner'] = user.id


async def owns_catalog_model(request, user, model_id):
    from open_webui.routers import openai

    model = request.app.state.OPENAI_MODELS.get(model_id)
    if model is None:
        await openai.get_all_models(request, user=user)
        model = request.app.state.OPENAI_MODELS.get(model_id)
    return model is not None and model.get('_stackhub_private_owner') == user.id


_model_state = ContextVar('stackhub_model_state', default=None)
_factories = {'MODELS': dict, 'OPENAI_MODELS': dict, 'OLLAMA_MODELS': dict, 'BASE_MODELS': list}


class ScopedState:
    def __init__(self, state):
        object.__setattr__(self, 'global_state', state)

    def __getattr__(self, name):
        state = _model_state.get()
        if state is not None and name in _factories:
            return state.setdefault(name, _factories[name]())
        return getattr(self.global_state, name)

    def __setattr__(self, name, value):
        state = _model_state.get()
        if state is not None and name in _factories:
            state[name] = value
        else:
            setattr(self.global_state, name, value)


class ModelRequestScope:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] not in ('http', 'websocket'):
            return await self.app(scope, receive, send)
        token = _model_state.set({})
        try:
            await self.app(scope, receive, send)
        finally:
            _model_state.reset(token)


def install_model_scope(app):
    from open_webui.routers import openai

    app.state = ScopedState(app.state)
    app.add_middleware(ModelRequestScope)
    original = openai.get_all_models

    async def fresh_catalog(*args, **kwargs):
        return await original(*args, **kwargs, cache_read=False, cache_write=False)

    fresh_catalog.cache = original.cache
    openai.get_all_models = fresh_catalog


def patch_backend(root):
    root = Path(root)
    changes = {
        root / 'utils/headers.py': [("    config = config or {}\n    cookies = getattr(request, 'cookies', {})", "    from open_webui.utils.stackhub_models import model_headers\n\n    scoped = model_headers(request, url, user)\n    if scoped is not None:\n        return scoped\n    config = config or {}\n    cookies = getattr(request, 'cookies', {})")],
        root / 'utils/models.py': [
            ("    use_cache = config.get('models.base_models_cache') and not refresh", "    use_cache = False  # Models catalogs are private to the request."),
            ("            if config.get('models.base_models_cache') and redis is not None:", "            if use_cache and redis is not None:"),
            ("        await publish_model_availability_events(request, base_models)", "        await publish_model_availability_events(request, [m for m in base_models if '_stackhub_private_owner' not in m])"),
            ("    config['router.models'] = await heal_router_models(models, config)", "    config['router.models'] = await heal_router_models([m for m in models if '_stackhub_private_owner' not in m], config)"),
            ("async def check_model_access(user, model, model_info=None, db=None):\n", "async def check_model_access(user, model, model_info=None, db=None):\n    if model.get('_stackhub_private_owner') == user.id:\n        return\n"),
            ("        for model in models:\n            model_info = model_infos.get(model['id'])", "        for model in models:\n            if '_stackhub_private_owner' in model:\n                if model['_stackhub_private_owner'] == user.id:\n                    filtered_models.append(model)\n                continue\n            model_info = model_infos.get(model['id'])"),
        ],
        root / 'routers/openai.py': [
            ("from open_webui.utils.payload import (", "from open_webui.utils.stackhub_models import is_private_models_url, owns_catalog_model, tag_model\nfrom open_webui.utils.payload import ("),
            ("            model_ids = api_config.get('model_ids', [])\n\n            if enable:", "            model_ids = [] if is_private_models_url(url) else api_config.get('model_ids', [])\n\n            if enable:"),
            ("            for model in model_list:\n                # Remove name", "            for model in model_list:\n                tag_model(model, url, user)\n                # Remove name"),
            ("    for model in models.get('data', []):\n        model_info = model_infos.get(model['id'])", "    for model in models.get('data', []):\n        if '_stackhub_private_owner' in model:\n            if model['_stackhub_private_owner'] == user.id:\n                filtered_models.append(model)\n            continue\n        model_info = model_infos.get(model['id'])"),
            ("    elif tether_model is None:\n        await check_model_access(user, None, bypass_filter)", "    elif tether_model is None and not await owns_catalog_model(request, user, model_id):\n        await check_model_access(user, None, bypass_filter)"),
        ],
    }
    patched = {}
    for path, edits in changes.items():
        value = path.read_text()
        for original, replacement in edits:
            if value.count(replacement) == 1:
                continue
            if value.count(original) != 1:
                raise RuntimeError(f'Unsupported Open WebUI source: {path.name}')
            value = value.replace(original, replacement, 1)
        compile(value, str(path), 'exec')
        patched[path] = value
    main = root / 'main.py'
    marker = 'from open_webui.utils.stackhub_models import install_model_scope\ninstall_model_scope(app)\n'
    value = main.read_text()
    patched[main] = value if marker in value else value + '\n\n' + marker
    compile(patched[main], str(main), 'exec')
    module = root / 'utils/stackhub_models.py'
    patched[module] = Path(__file__).read_text()
    for path, value in patched.items():
        path.write_text(value)


if __name__ == '__main__':
    import sys

    patch_backend(sys.argv[1])
