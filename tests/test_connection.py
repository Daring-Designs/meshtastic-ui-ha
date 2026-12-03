"""Tests for connection.py config read/write, focused on fixed-position handling."""
from unittest.mock import MagicMock

import pytest

from custom_components.meshtastic_ui import connection as connection_mod
from custom_components.meshtastic_ui.connection import (
    ConnectionType,
    MeshtasticConnection,
)


@pytest.fixture
def conn():
    """A connection with a mocked hass executor and radio interface."""
    hass = MagicMock()

    async def _run_in_executor(func, *args):
        return func(*args)

    hass.async_add_executor_job = _run_in_executor

    conn = MeshtasticConnection(hass, ConnectionType.TCP, hostname="test-host")
    conn._interface = MagicMock()
    return conn


class TestGetConfigFixedPosition:
    """async_get_config must merge the node's coordinates into the position section."""

    def _prepare(self, conn, monkeypatch, node_position):
        iface = conn._interface
        iface.localNode.channels = []
        iface.metadata = {}
        iface.getMyNodeInfo.return_value = {
            "user": {"longName": "Test Node"},
            "position": node_position,
        }
        monkeypatch.setattr(
            connection_mod,
            "_message_to_dict",
            lambda proto, **kwargs: {"position": {"fixed_position": True}},
        )
        monkeypatch.setattr(
            connection_mod, "_fill_enum_defaults", lambda proto, d: None
        )

    async def test_merges_coordinates_from_node_position(self, conn, monkeypatch):
        self._prepare(
            conn,
            monkeypatch,
            {"latitude": 40.123456, "longitude": -86.654321, "altitude": 250},
        )

        result = await conn.async_get_config()

        position = result["local_config"]["position"]
        assert position["fixed_lat"] == 40.123456
        assert position["fixed_lng"] == -86.654321
        assert position["fixed_altitude"] == 250

    async def test_falls_back_to_integer_coordinates(self, conn, monkeypatch):
        self._prepare(
            conn,
            monkeypatch,
            {"latitudeI": 401234560, "longitudeI": -866543210},
        )

        result = await conn.async_get_config()

        position = result["local_config"]["position"]
        assert position["fixed_lat"] == pytest.approx(40.123456)
        assert position["fixed_lng"] == pytest.approx(-86.654321)
        assert position["fixed_altitude"] == 0

    async def test_handles_missing_node_position(self, conn, monkeypatch):
        self._prepare(conn, monkeypatch, {})

        result = await conn.async_get_config()

        position = result["local_config"]["position"]
        assert position["fixed_lat"] == 0
        assert position["fixed_lng"] == 0
        assert position["fixed_altitude"] == 0


class TestSplitMqttAddress:
    """_split_mqtt_address must extract host:port and default to 1883."""

    def test_plain_host(self):
        assert connection_mod._split_mqtt_address("mqtt.meshtastic.org") == (
            "mqtt.meshtastic.org", 1883,
        )

    def test_host_with_port(self):
        assert connection_mod._split_mqtt_address("broker.local:8883") == (
            "broker.local", 8883,
        )

    def test_bare_ipv6_left_intact(self):
        assert connection_mod._split_mqtt_address("2001:db8::1") == (
            "2001:db8::1", 1883,
        )

    def test_bracketed_ipv6_with_port(self):
        assert connection_mod._split_mqtt_address("[::1]:8883") == ("[::1]", 8883)

    def test_out_of_range_port_left_intact(self):
        assert connection_mod._split_mqtt_address("host:99999") == (
            "host:99999", 1883,
        )


class TestConfigMqttPort:
    """The MQTT port must round-trip through the address string."""

    async def test_get_config_splits_port_from_address(self, conn, monkeypatch):
        iface = conn._interface
        iface.localNode.channels = []
        iface.metadata = {}
        iface.getMyNodeInfo.return_value = {}
        monkeypatch.setattr(
            connection_mod,
            "_message_to_dict",
            lambda proto, **kwargs: {"mqtt": {"address": "broker.local:8883"}},
        )
        monkeypatch.setattr(
            connection_mod, "_fill_enum_defaults", lambda proto, d: None
        )

        result = await conn.async_get_config()

        mqtt = result["module_config"]["mqtt"]
        assert mqtt["address"] == "broker.local"
        assert mqtt["port"] == 8883

    async def test_set_config_folds_port_into_address(self, conn, monkeypatch):
        applied = {}
        monkeypatch.setattr(
            connection_mod,
            "_apply_protobuf_values",
            lambda obj, values, ctx: applied.update(values),
        )

        await conn.async_set_config(
            "mqtt", {"address": "broker.local", "port": 8883, "enabled": True}
        )

        assert applied["address"] == "broker.local:8883"
        assert "port" not in applied
        conn._interface.localNode.writeConfig.assert_called_once_with("mqtt")

    async def test_set_config_default_port_omitted_from_address(self, conn, monkeypatch):
        applied = {}
        monkeypatch.setattr(
            connection_mod,
            "_apply_protobuf_values",
            lambda obj, values, ctx: applied.update(values),
        )

        await conn.async_set_config(
            "mqtt", {"address": "broker.local:8883", "port": 1883}
        )

        assert applied["address"] == "broker.local"
        assert "port" not in applied


class TestSetConfigFixedPosition:
    """async_set_config must never overwrite the radio's position with zeros."""

    async def test_skips_set_fixed_position_without_coordinates(self, conn):
        node = conn._interface.localNode

        await conn.async_set_config(
            "position",
            {"fixed_position": True, "fixed_lat": 0, "fixed_lng": 0, "fixed_altitude": 0},
        )

        node.setFixedPosition.assert_not_called()
        node.removeFixedPosition.assert_not_called()

    async def test_pushes_fixed_position_with_coordinates(self, conn):
        node = conn._interface.localNode

        await conn.async_set_config(
            "position",
            {
                "fixed_position": True,
                "fixed_lat": 40.123456,
                "fixed_lng": -86.654321,
                "fixed_altitude": 250,
            },
        )

        node.setFixedPosition.assert_called_once_with(40.123456, -86.654321, 250)

    async def test_removes_fixed_position_when_disabled(self, conn):
        node = conn._interface.localNode

        await conn.async_set_config(
            "position",
            {"fixed_position": False, "fixed_lat": 0, "fixed_lng": 0, "fixed_altitude": 0},
        )

        node.removeFixedPosition.assert_called_once()
        node.setFixedPosition.assert_not_called()


class TestIsRepeated:
    """protobuf 7 dropped FieldDescriptor.label; is_repeated replaces it (#81)."""

    @pytest.mark.parametrize("repeated", [True, False])
    def test_uses_is_repeated_without_label(self, repeated):
        from types import SimpleNamespace

        field = SimpleNamespace(is_repeated=repeated)
        assert connection_mod._is_repeated(field) is repeated


class TestRequestNodeinfo:
    """A node-info request must carry our own identity, never a blank one."""

    async def test_sends_own_user(self, conn):
        conn._interface.getMyUser.return_value = {
            "id": "!aabbccdd",
            "longName": "Gateway",
            "shortName": "GW",
            "hwModel": "HELTEC_V3",
            "macaddr": "AQIDBAUG",
        }

        await conn.async_request_nodeinfo("!11223344")

        user = conn._interface.sendData.call_args.args[0]
        assert user.long_name == "Gateway"
        assert user.short_name == "GW"
        assert user.id == "!aabbccdd"
        assert conn._interface.sendData.call_args.kwargs["wantResponse"] is True

    async def test_skips_when_own_user_unknown(self, conn):
        conn._interface.getMyUser.return_value = None

        with pytest.raises(RuntimeError):
            await conn.async_request_nodeinfo("!11223344")

        conn._interface.sendData.assert_not_called()
