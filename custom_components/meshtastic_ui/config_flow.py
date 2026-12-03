"""Config flow for Meshtastic UI."""

from __future__ import annotations

import logging
import re
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import callback
from homeassistant.helpers.selector import (
    SelectOptionDict,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
)
from homeassistant.helpers.service_info.zeroconf import ZeroconfServiceInfo

from .const import (
    CONF_AUTO_REQUEST_NODEINFO,
    CONF_CONNECTION_TYPE,
    CONF_MONITORED_NODES,
    CONF_SERIAL_DEV_PATH,
    CONF_TCP_HOSTNAME,
    CONF_TCP_PORT,
    DEFAULT_TCP_PORT,
    DOMAIN,
)
from .store import normalize_node_id

_LOGGER = logging.getLogger(__name__)

_NODE_ID_RE = re.compile(r"![0-9a-fA-F]{8}")


def _node_id_from_properties(properties: dict[str, Any] | None) -> str | None:
    """Extract the radio's node ID (!hex) from mDNS TXT records, if advertised."""
    raw = (properties or {}).get("id")
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    if not isinstance(raw, str):
        return None
    raw = raw.strip()
    if _NODE_ID_RE.fullmatch(raw):
        return raw.lower()
    return None


class MeshtasticUiConfigFlow(ConfigFlow, domain=DOMAIN):
    """Config flow for Meshtastic UI integration."""

    VERSION = 2

    def __init__(self) -> None:
        """Initialize the config flow."""
        self._connection_type: str | None = None
        self._discovered_name: str | None = None
        self._discovered_host: str | None = None
        self._discovered_port: int | None = None
        self._validated_node_id: str | None = None

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        """Options: which mesh nodes get Home Assistant entities."""
        return MeshtasticUiOptionsFlow()

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Step 1: Choose connection type."""
        if user_input is not None:
            self._connection_type = user_input[CONF_CONNECTION_TYPE]
            if self._connection_type == "tcp":
                return await self.async_step_tcp()
            if self._connection_type == "serial":
                return await self.async_step_serial()

        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema(
                {
                    vol.Required(CONF_CONNECTION_TYPE, default="tcp"): vol.In(
                        {
                            "tcp": "TCP/IP (network)",
                            "serial": "Serial (USB)",
                        }
                    ),
                }
            ),
        )

    async def async_step_zeroconf(
        self, discovery_info: ZeroconfServiceInfo
    ) -> ConfigFlowResult:
        """Handle mDNS/zeroconf discovery of a Meshtastic radio."""
        host = discovery_info.host
        if discovery_info.type == "_meshtastic._tcp.local.":
            port = discovery_info.port or DEFAULT_TCP_PORT
        else:
            port = DEFAULT_TCP_PORT

        # Prefer the stable node ID from TXT records (newer firmware) over
        # the IP so a DHCP address change updates the existing entry instead
        # of rediscovering the radio as a new device.
        node_id = _node_id_from_properties(discovery_info.properties)
        await self.async_set_unique_id(node_id or f"tcp:{host}")
        self._abort_if_unique_id_configured(
            updates={CONF_TCP_HOSTNAME: host, CONF_TCP_PORT: port}
        )

        self._discovered_host = host
        self._discovered_port = port
        self._discovered_name = (
            discovery_info.name.split(".")[0] if discovery_info.name else host
        )

        self.context["title_placeholders"] = {
            "name": self._discovered_name,
            "address": f"{host}:{port}",
        }

        return await self.async_step_zeroconf_confirm()

    async def async_step_zeroconf_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm zeroconf discovery."""
        errors: dict[str, str] = {}

        if user_input is not None:
            error = await self._async_validate_tcp(
                self._discovered_host, self._discovered_port
            )
            if error:
                errors["base"] = error
            else:
                # Older firmware doesn't advertise its node ID over mDNS;
                # validation just learned it, so re-key before creating.
                if self._validated_node_id:
                    await self.async_set_unique_id(self._validated_node_id)
                    self._abort_if_unique_id_configured(
                        updates={
                            CONF_TCP_HOSTNAME: self._discovered_host,
                            CONF_TCP_PORT: self._discovered_port,
                        }
                    )
                return self.async_create_entry(
                    title=f"Meshtastic ({self._discovered_host})",
                    data={
                        CONF_CONNECTION_TYPE: "tcp",
                        CONF_TCP_HOSTNAME: self._discovered_host,
                        CONF_TCP_PORT: self._discovered_port,
                    },
                )

        return self.async_show_form(
            step_id="zeroconf_confirm",
            description_placeholders={
                "name": self._discovered_name,
                "host": self._discovered_host,
                "port": str(self._discovered_port),
            },
            errors=errors,
        )

    async def async_step_tcp(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Step 2a: TCP connection details."""
        errors: dict[str, str] = {}

        if user_input is not None:
            hostname = user_input[CONF_TCP_HOSTNAME]
            port = user_input.get(CONF_TCP_PORT, DEFAULT_TCP_PORT)

            error = await self._async_validate_tcp(hostname, port)
            if error:
                errors["base"] = error
            else:
                await self.async_set_unique_id(
                    self._validated_node_id or f"tcp:{hostname}"
                )
                self._abort_if_unique_id_configured(
                    updates={CONF_TCP_HOSTNAME: hostname, CONF_TCP_PORT: port}
                )
                return self.async_create_entry(
                    title=f"Meshtastic ({hostname})",
                    data={
                        CONF_CONNECTION_TYPE: "tcp",
                        CONF_TCP_HOSTNAME: hostname,
                        CONF_TCP_PORT: port,
                    },
                )

        return self.async_show_form(
            step_id="tcp",
            data_schema=vol.Schema(
                {
                    vol.Required(CONF_TCP_HOSTNAME): str,
                    vol.Optional(CONF_TCP_PORT, default=DEFAULT_TCP_PORT): int,
                }
            ),
            errors=errors,
        )

    async def async_step_serial(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Step 2b: Serial connection details."""
        errors: dict[str, str] = {}

        if user_input is not None:
            dev_path = user_input[CONF_SERIAL_DEV_PATH]

            error = await self._async_validate_serial(dev_path)
            if error:
                errors["base"] = error
            else:
                await self.async_set_unique_id(f"serial:{dev_path}")
                self._abort_if_unique_id_configured()
                return self.async_create_entry(
                    title=f"Meshtastic ({dev_path})",
                    data={
                        CONF_CONNECTION_TYPE: "serial",
                        CONF_SERIAL_DEV_PATH: dev_path,
                    },
                )

        suggested = await self._async_detect_serial_ports()

        return self.async_show_form(
            step_id="serial",
            data_schema=vol.Schema(
                {
                    vol.Required(
                        CONF_SERIAL_DEV_PATH,
                        default=suggested,
                    ): str,
                }
            ),
            errors=errors,
        )

    async def _async_validate_tcp(self, hostname: str, port: int) -> str | None:
        """Test a TCP connection. Returns error key or None on success.

        On success, stashes the radio's node ID in self._validated_node_id
        (None if the radio didn't report one).
        """
        try:
            self._validated_node_id = await self.hass.async_add_executor_job(
                self._test_tcp_connection, hostname, port
            )
        except Exception as err:
            _LOGGER.debug("TCP validation failed: %s", err)
            return "cannot_connect"
        return None

    async def _async_validate_serial(self, dev_path: str) -> str | None:
        """Test a serial connection. Returns error key or None on success."""
        try:
            await self.hass.async_add_executor_job(
                self._test_serial_connection, dev_path
            )
        except Exception as err:
            _LOGGER.debug("Serial validation failed: %s", err)
            return "cannot_connect"
        return None

    @staticmethod
    def _test_tcp_connection(hostname: str, port: int) -> str | None:
        """Try connecting via TCP (runs in executor).

        Returns the radio's node ID (!hex) when available so the entry can
        be keyed on it instead of the (DHCP-changeable) IP address.
        """
        from meshtastic.tcp_interface import TCPInterface

        iface = TCPInterface(hostname=hostname, portNumber=port)
        try:
            node_num = getattr(iface.myInfo, "my_node_num", None)
        finally:
            iface.close()
        return f"!{node_num:08x}" if node_num is not None else None

    @staticmethod
    def _test_serial_connection(dev_path: str) -> None:
        """Try connecting via serial (runs in executor)."""
        from meshtastic.serial_interface import SerialInterface

        iface = SerialInterface(devPath=dev_path)
        iface.close()

    async def _async_detect_serial_ports(self) -> str:
        """Auto-detect Meshtastic serial ports."""
        try:
            ports = await self.hass.async_add_executor_job(self._find_serial_ports)
            if ports:
                return ports[0]
        except Exception:  # noqa: BLE001
            pass
        return "/dev/ttyUSB0"

    @staticmethod
    def _find_serial_ports() -> list[str]:
        """Find Meshtastic serial ports (runs in executor)."""
        from meshtastic.util import findPorts

        return findPorts()


class MeshtasticUiOptionsFlow(OptionsFlow):
    """Pick the mesh nodes that become Home Assistant devices."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Show a multi-select of nodes this radio has heard."""
        errors: dict[str, str] = {}
        if user_input is not None:
            selected = [
                normalize_node_id(node_id.strip())
                for node_id in user_input.get(CONF_MONITORED_NODES, [])
            ]
            if all(_NODE_ID_RE.fullmatch(node_id) for node_id in selected):
                return self.async_create_entry(
                    data={
                        **self.config_entry.options,
                        CONF_MONITORED_NODES: sorted({node_id.lower() for node_id in selected}),
                        CONF_AUTO_REQUEST_NODEINFO: user_input.get(
                            CONF_AUTO_REQUEST_NODEINFO, False
                        ),
                    }
                )
            errors[CONF_MONITORED_NODES] = "invalid_node_id"

        entry_data = (
            self.hass.data.get(DOMAIN, {})
            .get("entries", {})
            .get(self.config_entry.entry_id)
        )
        nodes = entry_data["store"].get_nodes() if entry_data else {}
        local_num = entry_data["ts"].get("local_node_num") if entry_data else None
        local_id = f"!{local_num:08x}" if local_num is not None else None
        current = list(self.config_entry.options.get(CONF_MONITORED_NODES, []))

        options = sorted(
            (
                SelectOptionDict(
                    value=node_id,
                    label=f"{data.get('name') or node_id} ({node_id})",
                )
                for node_id, data in nodes.items()
                if node_id != local_id and _NODE_ID_RE.fullmatch(node_id)
            ),
            key=lambda option: option["label"].casefold(),
        )
        # Keep picks the store has since pruned, so saving doesn't drop them.
        known = {option["value"] for option in options}
        options += [
            SelectOptionDict(value=node_id, label=node_id)
            for node_id in current
            if node_id not in known
        ]

        return self.async_show_form(
            step_id="init",
            data_schema=vol.Schema(
                {
                    vol.Optional(CONF_MONITORED_NODES, default=current): SelectSelector(
                        SelectSelectorConfig(
                            options=options,
                            multiple=True,
                            custom_value=True,
                            mode=SelectSelectorMode.DROPDOWN,
                        )
                    ),
                    vol.Optional(
                        CONF_AUTO_REQUEST_NODEINFO,
                        default=self.config_entry.options.get(
                            CONF_AUTO_REQUEST_NODEINFO, False
                        ),
                    ): bool,
                }
            ),
            errors=errors,
        )
