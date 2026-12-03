# Contributing to Meshtastic UI

Thanks for helping. This project is a Home Assistant integration that talks to a Meshtastic radio, so the most useful contributions are often the ones only you can make: a bug report from your hardware, or a pre-release tried on your mesh.

- [Ways to help](#ways-to-help)
- [Reporting a bug](#reporting-a-bug)
- [Testing a pre-release](#testing-a-pre-release)
- [Setting up for development](#setting-up-for-development)
- [Testing your change](#testing-your-change)
- [Opening a pull request](#opening-a-pull-request)
- [Translations](#translations)
- [Releases](#releases)

## Ways to help

- **Report a bug** or suggest a feature in [Issues](https://github.com/Daring-Designs/meshtastic-ui-ha/issues).
- **Try a pre-release** and say what you saw. Most changes are developed without access to your radio model, firmware or mesh.
- **Translate** the interface into another language.
- **Send a pull request** for a fix or a feature. For anything larger than a small fix, open an issue first so we can agree on the approach before you write it.

## Reporting a bug

Search the open issues first. If yours is new, include:

- The Meshtastic UI version and the Home Assistant version.
- The radio model, its firmware version, and how it is connected (TCP or Serial).
- What you did, what you expected, and what happened instead.
- A screenshot if the problem is visible.
- Log lines if there are any. To get more detail, add this to `configuration.yaml`, restart, and reproduce the problem:

  ```yaml
  logger:
    logs:
      custom_components.meshtastic_ui: debug
  ```

Remove node names, positions and channel keys from logs and screenshots if you don't want them public.

## Testing a pre-release

Pre-releases are tagged like `v1.2.0-rc.4` and listed on the [Releases](https://github.com/Daring-Designs/meshtastic-ui-ha/releases) page with notes on what changed.

1. In HACS, open **Meshtastic UI**, choose **Redownload** from the menu, and pick the pre-release version.
2. Restart Home Assistant.
3. Refresh the browser. If the panel still looks like the old version, clear the browser's cached files for your Home Assistant site.

Then use it the way you normally do, and try the things the release notes mention. Reply on the issue the change was for, or open a new one. "Works for me on a Heltec V3 with firmware 2.7.x over TCP" is as useful as a bug report.

To go back, redownload the last stable version the same way.

## Setting up for development

You need Python 3.14 or newer. On an older Python, pip quietly installs a years-old test plugin and the tests fail in confusing ways.

```bash
git clone https://github.com/Daring-Designs/meshtastic-ui-ha.git
cd meshtastic-ui-ha
python3.14 -m venv .venv
source .venv/bin/activate
pip install -e ".[test]"
```

That is enough to work on the Python backend and the frontend. The frontend files in `custom_components/meshtastic_ui/ha_frontend/` are plain ES modules that Home Assistant serves as they are, so there is no build step for them.

You only need Node.js to update the bundled libraries (Lit, Leaflet, D3) in `ha_frontend/vendor/`:

```bash
npm install
npm run build
```

The README's [Architecture](README.md#architecture) section shows where things live.

## Testing your change

### Automated tests

```bash
pytest
```

The whole suite runs in a few seconds and must pass before you open a pull request. It also runs on every pull request.

The tests never talk to a real radio. The radio connection is replaced with a mock (see `tests/conftest.py`), and packets are fed in as plain dictionaries.

When you change backend behaviour, add or update a test for it:

| You changed | Tests live in |
| --- | --- |
| Packet handling, node sync, setup | `tests/test_init.py` |
| Stored messages, nodes, traceroutes | `tests/test_store.py` |
| Radio calls in `connection.py` | `tests/test_connection.py` |
| WebSocket commands | `tests/test_websocket_api.py` |
| Entities, actions, triggers, options | `tests/test_automation.py`, `tests/test_sensor.py`, `tests/test_switch.py` |
| Setup wizard | `tests/test_config_flow.py` |

A bug fix should come with a test that fails without the fix.

### Frontend changes

There are no automated tests for the frontend, so check it by hand:

1. Run a syntax check on the files you touched:

   ```bash
   node --check custom_components/meshtastic_ui/ha_frontend/views.js
   ```

2. Load the panel in a browser (see below) and use the thing you changed.
3. Open the browser's developer console and confirm there are no new errors.
4. Check a narrow window or a phone. The layout changes below 768 px and again below 600 px.
5. If your theme matters to the change, check both a light and a dark theme.

### Trying it in Home Assistant

1. Copy `custom_components/meshtastic_ui/` into the `config/custom_components/` folder of a Home Assistant install. A test install is safer than your main one.
2. Restart Home Assistant.
3. Refresh the browser. If old JavaScript sticks around, clear the browser's cached files for the site. A hard refresh is often not enough, because Home Assistant loads the panel after the page is up.

Changes to Python files need a restart. Changes to frontend files only need a browser refresh.

### Changes that touch the radio

Anything that sends packets, reads or writes radio configuration, or depends on timing can only be confirmed on real hardware. If you tested on a radio, say which one. If you could not, say so in the pull request, so someone with the hardware can try the pre-release.

Be considerate of the mesh while testing. Avoid loops or automations that transmit repeatedly on a shared channel.

## Opening a pull request

- Branch from `main` and keep each pull request to one change.
- Title it the way the commit history does: `fix(nodes): ...`, `feat(map): ...`, `docs: ...`.
- Link the issue with `Fixes #123` in the description.
- Describe what the user will notice, and note any change in existing behaviour.
- Say how you tested it: which tests you added, what you tried in the browser, and which radio and firmware if any.
- If you add or change text in the interface, put it in `ha_frontend/locales/en.js` rather than in the component. Add the other languages if you can; a key that is missing from a language falls back to English.
- Add a screenshot for visible changes.

Every pull request runs these checks:

- **Tests**: the `pytest` suite and a syntax check of the frontend files.
- **Hassfest** and **HACS**: Home Assistant's and HACS's own validation of the integration.
- **CodeQL**: security scanning.

## Translations

The interface text lives in two places:

- `custom_components/meshtastic_ui/ha_frontend/locales/` holds the panel's text, one file per language (`en.js`, `ru.js`).
- `custom_components/meshtastic_ui/translations/` holds the setup wizard and options text (`en.json`, `ru.json`).

To add a language:

1. Copy the English file in each folder and name it with the language code Home Assistant uses, for example `de.js` and `de.json`.
2. Translate the values. Leave the keys and anything in `{braces}` unchanged.
3. Register the panel file in `ha_frontend/i18n.js`: import it and add it to the `locales` object next to `en` and `ru`.

Counted text has one entry per plural form (`one`, `other`, and for some languages `few` and `many`). Use the forms your language needs; `ru.js` shows a language with four.

The panel follows the language set in your Home Assistant profile. Anything you leave untranslated shows in English, so a partial translation is still welcome.

## Releases

Maintainers cut the releases. Changes merged to `main` go out in a pre-release first, and a stable release follows once a pre-release has had some use without new problems. The release notes list what changed and anything that behaves differently after upgrading.
