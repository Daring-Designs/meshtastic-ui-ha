import {
  LitElement,
  html,
  css,
} from "./vendor/lit/lit-element.js";
import { setLanguage, t } from "./i18n.js";

/* ── Import tab components ── */
import { formatRadioDisplayName } from "./views.js?v=1.1.4";
import "./settings.js?v=1.1.4";

const TS_POLL_MS = 10000;  // poll backend for time-series every 10s

// Suppress "Subscription not found" unhandled rejections from home-assistant-js-websocket.
// When our component disconnects while the WS connection is closing, unsub() sends
// unsubscribe_events that the server rejects (subscriptions already cleaned up).
// The library doesn't expose the promise from its internal sendMessagePromise call,
// so the rejection is unhandled.  This is harmless — suppress it.
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason;
  if (r && typeof r === "object" && r.code === "not_found") {
    e.preventDefault();
  }
});

// localStorage is shared across the whole HA origin — another dashboard/
// card filling the quota shouldn't be able to throw out of our click/data
// handlers. A thrown QuotaExceededError just means the preference silently
// doesn't persist for this load.
function requestUpdateTree(root) {
  for (const element of root.querySelectorAll("*")) {
    element.requestUpdate?.();
    if (element.shadowRoot) requestUpdateTree(element.shadowRoot);
  }
}

function lsGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore — see lsGet comment.
  }
}

// Tab ids double as route segments; labels come from panel.tabs.<id> at render time.
const TABS = ["radio", "messages", "nodes", "map", "settings"];

function _tabFromPath() {
  // Extract tab from URL path: /meshtastic-ui/messages → "messages"
  const parts = location.pathname.replace(/\/+$/, "").split("/");
  const tab = parts[parts.length - 1];
  return TABS.includes(tab) ? tab : null;
}

class MeshtasticUiPanel extends LitElement {
  static get properties() {
    return {
      hass: { type: Object },
      narrow: { type: Boolean },
      panel: { type: Object },
      _activeTab: { type: String },
      _gateways: { type: Array },
      _messages: { type: Object },
      _channels: { type: Array },
      _dms: { type: Array },
      _selectedConversation: { type: String },
      _nodes: { type: Object },
      _favoriteNodes: { type: Array },
      _ignoredNodes: { type: Array },
      _monitoredNodes: { type: Array },
      _deliveryStatuses: { type: Object },
      _waypoints: { type: Object },
      _traceroutes: { type: Object },
      _localNodeId: { type: String },
      _timeSeries: { type: Object },
      _packetTypes: { type: Object },
      _chartWindow: { type: Number },
      _pendingTraceroute: { type: String },
      _pendingPosition: { type: String },
      _pendingNodeinfo: { type: String },
      _tracerouteDialog: { type: Object },
      _unreadCounts: { type: Object },
      _channelNames: { type: Object },
      _notificationPrefs: { type: Object },
      _showNotificationModal: { type: Boolean },
      _nodeDialogId: { type: String },
      _nodeDialogFeedback: { type: String },
      _mapFocusNode: { type: Object },
      _showReconnectBanner: { type: Boolean },
      _reconnecting: { type: Boolean },
      _disconnecting: { type: Boolean },
      _radios: { type: Array },
      _selectedRadioId: { type: String },
      _radioUnread: { type: Object },
      _unreadByRadio: { type: Object },
    };
  }

  constructor() {
    super();
    this._activeTab = _tabFromPath() || "radio";
    this._gateways = [];
    this._messages = {};
    this._channels = [];
    this._dms = [];
    this._selectedConversation = "";
    this._nodes = {};
    this._favoriteNodes = [];
    this._ignoredNodes = [];
    this._monitoredNodes = [];
    this._deliveryStatuses = {}; // packet_id -> {status, error}
    this._waypoints = {};
    this._traceroutes = {};
    this._localNodeId = "";
    this._pendingTraceroute = null;
    this._pendingPosition = null;
    this._pendingNodeinfo = null;
    this._tracerouteDialog = null;
    this._tracerouteTimeoutId = null;
    this._channelNames = {};
    this._unreadByRadio = this._loadUnreadByRadio();
    this._unreadCounts = {};
    this._radioUnread = {};
    this._notificationPrefs = { enabled: false, service: "persistent_notification.create", filter: "all" };
    this._showNotificationModal = false;
    this._nodeDialogId = null;
    this._nodeDialogFeedback = "";
    this._mapFocusNode = null;
    this._showReconnectBanner = false;
    this._reconnecting = false;
    this._disconnecting = false;
    this._radios = [];
    this._selectedRadioId = lsGet("meshtastic_selected_radio") || null;
    this._updateRadioUnreadSummary();
    this._wsFailCount = 0;
    this._connectNote = "";
    this._timeSeries = null;
    this._packetTypes = null;
    this._chartWindow = parseInt(lsGet("meshtastic_chart_window"), 10) || 3600;
    this._tsPollingId = null;
    this._unsubscribeFn = null;
    this._unsubNodesFn = null;
    this._unsubDeliveryFn = null;
    this._unsubWaypointsFn = null;
    this._unsubTraceroutesFn = null;
    this._subscribing = false;
    this._subscribeGen = 0;
    this._prevConnection = null;
  }

  _loadUnreadByRadio() {
    try {
      const raw = lsGet("meshtastic_unread_by_radio");
      if (raw) return JSON.parse(raw);
      // Migrate from old single-dict format if present
      const old = lsGet("meshtastic_unread");
      if (old) {
        const parsed = JSON.parse(old);
        if (parsed && typeof parsed === "object") {
          const firstVal = Object.values(parsed)[0];
          if (typeof firstVal === "object" && firstVal !== null) return parsed;
          const sel = lsGet("meshtastic_selected_radio");
          if (sel) return { [sel]: parsed };
        }
      }
    } catch {}
    return {};
  }

  _getActiveUnreadCounts() {
    if (!this._selectedRadioId) return {};
    return this._unreadByRadio[this._selectedRadioId] || {};
  }

  _getOtherRadiosUnreadCount() {
    let total = 0;
    for (const [rid, counts] of Object.entries(this._unreadByRadio || {})) {
      if (rid !== this._selectedRadioId) {
        total += Object.values(counts || {}).reduce((a, b) => a + b, 0);
      }
    }
    return total;
  }

  _updateRadioUnreadSummary() {
    const summary = {};
    for (const [rid, counts] of Object.entries(this._unreadByRadio || {})) {
      const total = Object.values(counts || {}).reduce((a, b) => a + b, 0);
      if (total > 0) summary[rid] = total;
    }
    this._radioUnread = summary;
    this._unreadCounts = this._getActiveUnreadCounts();
  }

  connectedCallback() {
    super.connectedCallback();
    // Sync URL to current tab (replace, not push, on initial load).
    const basePath = this.panel?.url_path || "meshtastic-ui";
    if (!_tabFromPath()) {
      history.replaceState(null, "", `/${basePath}/${this._activeTab}`);
    }
    this._popstateHandler = () => {
      const tab = _tabFromPath();
      if (tab && tab !== this._activeTab) {
        this._activeTab = tab;
        this._onTabActivated(tab);
      }
    };
    window.addEventListener("popstate", this._popstateHandler);
    this._loadData();
    // Poll backend for time-series data (collected server-side even with no UI open)
    if (!this._tsPollingId) {
      // Radio state rides along so the connect/disconnect button tracks
      // drops and auto-reconnects instead of showing the state at page load.
      this._tsPollingId = setInterval(() => {
        this._loadTimeSeries();
        if (!this._reconnecting && !this._disconnecting) this._loadRadios();
      }, TS_POLL_MS);
    }
  }

  willUpdate(changed) {
    // Pick the locale before rendering so the first paint is already translated.
    if (changed.has("hass") && this.hass) {
      const languageChanged = setLanguage(this.hass.locale?.language || this.hass.language);
      this._languageChanged = languageChanged && this.hasUpdated;
    }
  }

  updated(changed) {
    if (this._languageChanged) {
      // Tab components only re-render when their own properties change, so
      // nudge every descendant to pick up the new language.
      this._languageChanged = false;
      requestUpdateTree(this.shadowRoot);
    }
    if (changed.has("hass") && this.hass) {
      const conn = this.hass.connection;
      if (this._prevConnection && this._prevConnection !== conn) {
        this._resetSubscriptions();
        this._prevConnection = conn;
        this._wsFailCount = 0;
        this._showReconnectBanner = false;
        this._loadData();
        return;
      }
      if (!this._prevConnection) {
        this._prevConnection = conn;
      }
      if (!this._unsubscribeFn && !this._subscribing) {
        this._loadData();
      }
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._popstateHandler) {
      window.removeEventListener("popstate", this._popstateHandler);
      this._popstateHandler = null;
    }
    // Connection is still alive here — properly unsubscribe server-side.
    this._unsubscribe();
    this._prevConnection = null;
    if (this._tsPollingId) {
      clearInterval(this._tsPollingId);
      this._tsPollingId = null;
    }
    if (this._tracerouteTimeoutId) {
      clearTimeout(this._tracerouteTimeoutId);
      this._tracerouteTimeoutId = null;
    }
  }

  _resetSubscriptions() {
    this._subscribeGen++;
    this._unsubscribeFn = null;
    this._unsubNodesFn = null;
    this._unsubDeliveryFn = null;
    this._unsubWaypointsFn = null;
    this._unsubTraceroutesFn = null;
    this._subscribing = false;
  }

  /* ── Data loading ── */

  async _loadData() {
    this._deliveryStatuses = {};
    // Load the list of configured radios first so subsequent commands can
    // tag themselves with the right radio_id.
    await this._loadRadios();
    await this._loadGateways();
    await this._loadMessages();
    await this._loadNodes();
    await this._loadWaypoints();
    await this._loadTraceroutes();
    await this._loadNotificationPrefs();
    await this._loadTimeSeries();
    this._subscribe();
  }

  async _wsCommand(type, data = {}) {
    if (!this.hass) return null;
    try {
      // Inject the currently selected radio_id so backend routes the
      // request to the right config entry. The /radios command itself
      // doesn't take a radio_id; everything else does.
      const payload = { type, ...data };
      if (this._selectedRadioId && type !== "meshtastic_ui/radios") {
        payload.radio_id = this._selectedRadioId;
      }
      const result = await this.hass.callWS(payload);
      if (this._wsFailCount > 0) {
        this._wsFailCount = 0;
        this._showReconnectBanner = false;
      }
      return result;
    } catch (err) {
      this._wsFailCount++;
      if (this._wsFailCount >= 2) this._showReconnectBanner = true;
      return null;
    }
  }

  async _loadRadios() {
    const result = await this._wsCommand("meshtastic_ui/radios");
    if (!result) return;
    this._radios = result.radios || [];
    // Pick a sensible default selection.
    const ids = this._radios.map((r) => r.radio_id);
    if (!this._selectedRadioId || !ids.includes(this._selectedRadioId)) {
      this._selectedRadioId = ids[0] || null;
      if (this._selectedRadioId) {
        lsSet("meshtastic_selected_radio", this._selectedRadioId);
      }
    }
    this._updateRadioUnreadSummary();
    // After an HA restart or BLE reconnect the panel can load while the radio
    // is still sending its config, leaving channel names and nodes empty.
    // Reload them once the radio has reported its channels.
    const active = this._radios.find((r) => r.radio_id === this._selectedRadioId);
    if (active?.state === "connected" && !this._gateways.some((g) => g.channels?.length)) {
      await this._loadGateways();
      if (this._gateways.some((g) => g.channels?.length)) await this._loadNodes();
    }
  }

  async _switchRadio(radioId) {
    if (!radioId || radioId === this._selectedRadioId) return;
    this._selectedRadioId = radioId;
    lsSet("meshtastic_selected_radio", radioId);
    this._updateRadioUnreadSummary();

    // Drop in-memory state so we don't render stale data while reloading.
    this._messages = {};
    this._channels = [];
    this._dms = [];
    this._channelNames = {};
    this._nodes = {};
    this._favoriteNodes = [];
    this._ignoredNodes = [];
    this._waypoints = {};
    this._traceroutes = {};
    this._gateways = [];
    this._timeSeries = null;
    this._packetTypes = null;
    this._localNodeId = "";
    // Re-establish subscriptions for the new radio.
    await this._unsubscribe();
    this._resetSubscriptions();
    await this._loadData();
    this.requestUpdate();
  }

  // `disconnect` is what the clicked control showed, not the cached state:
  // the radio may have dropped or reconnected since the last poll, and a
  // "reconnect" click must never turn into a disconnect.
  async _handleConnectionToggle(targetRadioId = null, disconnect = false) {
    if (this._reconnecting || this._disconnecting) return;

    const radioId = targetRadioId || this._selectedRadioId;
    const radios = this._radios || [];
    const activeRadio = radios.find((r) => r.radio_id === radioId) || radios[0];

    try {
      if (disconnect) {
        this._disconnecting = true;
        this.requestUpdate();
        const payload = { type: "meshtastic_ui/disconnect" };
        if (radioId) payload.radio_id = radioId;
        await this._callWSWithTimeout(payload);
      } else {
        this._reconnecting = true;
        this.requestUpdate();
        const payload = { type: "meshtastic_ui/reconnect" };
        if (radioId) payload.radio_id = radioId;
        const result = await this._callWSWithTimeout(payload);
        if (result?.in_progress) this._flashConnectNote(t("radio.connection.attempt_running"));
        const connType = (activeRadio?.connection_type || "").toLowerCase();
        if (connType === "ble") {
          await new Promise((r) => setTimeout(r, 6000));
        } else {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    } catch (err) {
      console.error("Connection toggle failed:", err);
    } finally {
      this._disconnecting = false;
      this._reconnecting = false;
      await this._loadRadios();
      await this._loadGateways();
      this.requestUpdate();
      // BLE connects and the config handshake can outlast the wait above, so
      // keep refreshing until the radio reports its channels.
      for (let i = 0; !disconnect && i < 10 && !this._gateways.some((g) => g.channels?.length); i++) {
        await new Promise((r) => setTimeout(r, 3000));
        await this._loadRadios();
        await this._loadGateways();
      }
    }
  }

  // A command lost across an HA restart can leave its promise pending, which
  // would keep the connect button disabled until the page is reloaded.
  _callWSWithTimeout(payload, ms = 20000) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${payload.type} timed out`)), ms);
    });
    return Promise.race([this.hass.callWS(payload), timeout]).finally(() => clearTimeout(timer));
  }

  _flashConnectNote(text) {
    this._connectNote = text;
    this.requestUpdate();
    clearTimeout(this._connectNoteTimer);
    this._connectNoteTimer = setTimeout(() => {
      this._connectNote = "";
      this.requestUpdate();
    }, 8000);
  }

  async _handleReconnectClick(targetRadioId = null) {
    return this._handleConnectionToggle(targetRadioId, false);
  }

  async _loadGateways() {
    const result = await this._wsCommand("meshtastic_ui/gateways");
    if (result) {
      this._gateways = result.gateways || [];
      if (this._gateways.length > 0) {
        const gw = this._gateways[0];
        if (gw.node_id) this._localNodeId = gw.node_id;
      }
      // Build channel name map and seed channel list from gateway data.
      const channelNames = {};
      const gwChannels = [];
      for (const gw of this._gateways) {
        for (const ch of gw.channels || []) {
          const key = String(ch.index);
          channelNames[key] = ch.name;
          if (!gwChannels.includes(key)) gwChannels.push(key);
        }
      }
      // A disconnected or still-handshaking radio reports no channels. Keep
      // the last known names instead of falling back to "Channel N" labels.
      if (gwChannels.length > 0) this._channelNames = channelNames;
      const merged = [...new Set([...gwChannels, ...this._channels])];
      merged.sort((a, b) => Number(a) - Number(b));
      this._channels = merged;
    }
  }

  async _loadMessages() {
    const result = await this._wsCommand("meshtastic_ui/messages");
    if (result) {
      this._messages = result.messages || {};
      // Merge message channels with gateway-derived channels.
      const msgChannels = result.channels || [];
      const all = [...new Set([...Object.keys(this._channelNames || {}), ...msgChannels])];
      all.sort((a, b) => Number(a) - Number(b));
      this._channels = all;
      this._dms = result.dms || [];
    }
  }

  async _loadNodes() {
    const result = await this._wsCommand("meshtastic_ui/nodes");
    if (result) {
      this._nodes = result.nodes || {};
      this._favoriteNodes = result.favorite_nodes || [];
      this._ignoredNodes = result.ignored_nodes || [];
      this._monitoredNodes = result.monitored_nodes || [];
    }
  }

  async _loadWaypoints() {
    const result = await this._wsCommand("meshtastic_ui/get_waypoints");
    if (result) this._waypoints = result.waypoints || {};
  }

  async _loadTraceroutes() {
    const result = await this._wsCommand("meshtastic_ui/get_traceroutes");
    if (result) this._traceroutes = result.traceroutes || {};
  }

  async _loadNotificationPrefs() {
    const result = await this._wsCommand("meshtastic_ui/get_notification_prefs");
    if (result) this._notificationPrefs = result;
  }

  async _loadTimeSeries() {
    const result = await this._wsCommand("meshtastic_ui/get_timeseries", { window: this._chartWindow });
    if (result?.timeseries) {
      this._timeSeries = result.timeseries;
      this._tsBucketInterval = result.bucketInterval || 10;
    }
    if (result?.packetTypes) {
      this._packetTypes = result.packetTypes;
    }
  }

  _subscribe() {
    if (!this.hass || this._subscribing) return;
    this._subscribing = true;

    const conn = this.hass.connection;
    const gen = ++this._subscribeGen;

    const safeThen = (key) => (unsub) => {
      if (this._subscribeGen !== gen) {
        try { unsub(); } catch (_) {}
        return;
      }
      this[key] = unsub;
    };

    // Subscribe without a radio_id so the panel receives events from every
    // configured radio. _handleRealtimeMessage routes them — events from the
    // selected radio render in the chat; others bump the per-radio unread
    // counter so the gateway switcher can show a red dot.
    if (!this._unsubscribeFn) {
      conn.subscribeMessage(
        (event) => this._handleRealtimeMessage(event),
        { type: "meshtastic_ui/subscribe" }
      )
      .then(safeThen("_unsubscribeFn"))
      .catch((err) => console.warn("Subscribe failed:", err));
    }

    if (!this._unsubNodesFn) {
      conn.subscribeMessage(
        (event) => this._handleNodeUpdate(event),
        { type: "meshtastic_ui/subscribe_nodes" }
      )
      .then(safeThen("_unsubNodesFn"))
      .catch((err) => console.warn("Subscribe nodes failed:", err));
    }

    if (!this._unsubDeliveryFn) {
      conn.subscribeMessage(
        (event) => this._handleDeliveryStatus(event),
        { type: "meshtastic_ui/subscribe_delivery" }
      )
      .then(safeThen("_unsubDeliveryFn"))
      .catch((err) => console.warn("Subscribe delivery failed:", err));
    }

    if (!this._unsubWaypointsFn) {
      conn.subscribeMessage(
        (event) => this._handleWaypointUpdate(event),
        { type: "meshtastic_ui/subscribe_waypoints" }
      )
      .then(safeThen("_unsubWaypointsFn"))
      .catch((err) => console.warn("Subscribe waypoints failed:", err));
    }

    if (!this._unsubTraceroutesFn) {
      conn.subscribeMessage(
        (event) => this._handleTracerouteResult(event),
        { type: "meshtastic_ui/subscribe_traceroutes" }
      )
      .then(safeThen("_unsubTraceroutesFn"))
      .catch((err) => console.warn("Subscribe traceroutes failed:", err));
    }
  }

  _unsubscribe() {
    this._subscribeGen++;
    const connected = this.hass?.connection?.connected;
    const fns = [
      "_unsubscribeFn", "_unsubNodesFn", "_unsubDeliveryFn",
      "_unsubWaypointsFn", "_unsubTraceroutesFn",
    ];
    for (const key of fns) {
      if (this[key]) {
        if (connected) {
          try { const r = this[key](); if (r && r.then) r.catch(() => {}); } catch (_) {}
        }
        this[key] = null;
      }
    }
    this._subscribing = false;
  }

  _handleRealtimeMessage(data) {
    const key = data.type === "dm" ? data.partner : data.channel;
    if (!key) return;

    const eventEntryId = data.entry_id || this._selectedRadioId;

    // Route message into active chat if it matches selected radio
    if (eventEntryId === this._selectedRadioId) {
      if (!this._messages[key]) {
        this._messages[key] = [];
        if (data.type === "dm" && !this._dms.includes(key)) {
          this._dms = [...this._dms, key];
        } else if (data.type === "channel" && !this._channels.includes(key)) {
          this._channels = [...this._channels, key];
        }
      }

      this._messages = {
        ...this._messages,
        [key]: [...(this._messages[key] || []), data],
      };
    }

    // Increment unread count unless user is viewing this exact conversation on this radio
    if (!data._outgoing && eventEntryId) {
      const isViewing =
        eventEntryId === this._selectedRadioId &&
        this._activeTab === "messages" &&
        this._selectedConversation === key;

      if (!isViewing) {
        const currentForRadio = { ...(this._unreadByRadio[eventEntryId] || {}) };
        currentForRadio[key] = (currentForRadio[key] || 0) + 1;

        this._unreadByRadio = {
          ...this._unreadByRadio,
          [eventEntryId]: currentForRadio,
        };
        lsSet("meshtastic_unread_by_radio", JSON.stringify(this._unreadByRadio));
        this._updateRadioUnreadSummary();
      }
    }
  }

  _handleNodeUpdate(event) {
    const { node_id, data } = event;
    if (!node_id) return;
    this._nodes = {
      ...this._nodes,
      [node_id]: { ...(this._nodes[node_id] || {}), ...data },
    };
  }

  _handleDeliveryStatus(event) {
    const { packet_id, status, error } = event;
    if (!packet_id) return;
    this._deliveryStatuses = {
      ...this._deliveryStatuses,
      [packet_id]: { status, error },
    };
  }

  _handleWaypointUpdate(event) {
    const { action, waypoint_id, ...wpData } = event;
    if (action === "delete") {
      const { [waypoint_id]: _, ...rest } = this._waypoints;
      this._waypoints = rest;
    } else {
      this._waypoints = { ...this._waypoints, [waypoint_id]: wpData };
    }
  }

  _handleTracerouteResult(event) {
    const { from: fromId } = event;
    if (!fromId) return;
    this._traceroutes = { ...this._traceroutes, [fromId]: event };
    // Auto-open dialog if this matches pending traceroute
    if (this._pendingTraceroute === fromId) {
      clearTimeout(this._tracerouteTimeoutId);
      this._pendingTraceroute = null;
      this._tracerouteDialog = event;
    }
  }

  /* ── Tab switching ── */

  _toggleMenu() {
    this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true }));
  }

  _setTab(tab) {
    if (tab === this._activeTab) return;
    // A "View on Map" jump sets _mapFocusNode right before switching here;
    // drop it when leaving so later visits to the Map tab don't re-fly to it.
    if (tab !== "map") this._mapFocusNode = null;
    this._activeTab = tab;
    const basePath = this.panel?.url_path || "meshtastic-ui";
    history.pushState(null, "", `/${basePath}/${tab}`);
    this._onTabActivated(tab);
  }

  _onTabActivated(tab) {
    if (tab === "radio") { this._loadGateways(); this._loadTimeSeries(); }
    if (tab === "nodes") this._loadNodes();
    if (tab === "map") { this._loadNodes(); this._loadWaypoints(); this._loadTraceroutes(); }
  }

  /* ── Event handlers from child components ── */

  _onChartWindowChange(e) {
    const w = parseInt(e.detail.window, 10);
    if (w && w !== this._chartWindow) {
      this._chartWindow = w;
      lsSet("meshtastic_chart_window", String(w));
      this._loadTimeSeries();
    }
  }

  async _onReconnect(e) {
    const radioId = e?.detail?.radio_id || this._selectedRadioId;
    if (radioId) this._selectedRadioId = radioId;
    await this._handleReconnectClick(radioId);
  }

  async _onClearConversation(e) {
    const conv = e.detail?.conversation;
    if (!conv) return;
    const result = await this._wsCommand("meshtastic_ui/clear_messages", { conversation: conv });
    if (result == null) return;

    // Drop messages locally and refresh the conversation list.
    const { [conv]: _dropped, ...rest } = this._messages;
    this._messages = rest;
    this._channels = this._channels.filter((c) => c !== conv);
    this._dms = this._dms.filter((d) => d !== conv);
    if (this._selectedRadioId && this._unreadByRadio[this._selectedRadioId]?.[conv]) {
      const currentForRadio = { ...(this._unreadByRadio[this._selectedRadioId] || {}) };
      delete currentForRadio[conv];
      this._unreadByRadio = {
        ...this._unreadByRadio,
        [this._selectedRadioId]: currentForRadio,
      };
      lsSet("meshtastic_unread_by_radio", JSON.stringify(this._unreadByRadio));
      this._updateRadioUnreadSummary();
    }
    if (this._selectedConversation === conv) {
      this._selectedConversation = "";
    }
    this.requestUpdate();
  }

  async _onStorageCleared(e) {
    const kind = e.detail?.kind;
    if (kind === "clear_messages" || kind === "clear_all") {
      this._messages = {};
      this._channels = [];
      this._dms = [];
      if (this._selectedRadioId) {
        this._unreadByRadio = {
          ...this._unreadByRadio,
          [this._selectedRadioId]: {},
        };
        lsSet("meshtastic_unread_by_radio", JSON.stringify(this._unreadByRadio));
        this._updateRadioUnreadSummary();
      }
      await this._loadMessages();
    }
    if (kind === "clear_nodes" || kind === "clear_all") {
      this._nodes = {};
      this._traceroutes = {};
      this._favoriteNodes = [];
      this._ignoredNodes = [];
      await this._loadNodes();
      await this._loadTraceroutes();
    }
    if (kind === "clear_all") {
      this._waypoints = {};
      await this._loadWaypoints();
    }
    this.requestUpdate();
  }
    
  _onSelectConversation(e) {
    const conv = e.detail?.conversation;
    this._selectedConversation = conv;
    if (this._selectedRadioId && this._unreadByRadio[this._selectedRadioId]?.[conv]) {
      const currentForRadio = { ...(this._unreadByRadio[this._selectedRadioId] || {}) };
      delete currentForRadio[conv];
      this._unreadByRadio = {
        ...this._unreadByRadio,
        [this._selectedRadioId]: currentForRadio,
      };
      lsSet("meshtastic_unread_by_radio", JSON.stringify(this._unreadByRadio));
      this._updateRadioUnreadSummary();
    }
  }

  async _onSendMessage(e) {
    const { text, conversation, reply_id } = e.detail;
    const data = { text };
    if (this._dms.includes(conversation)) {
      data.to = conversation;
    } else {
      data.channel = parseInt(conversation, 10) || 0;
    }
    if (reply_id != null) data.reply_id = reply_id;
    const result = await this._wsCommand("meshtastic_ui/send_message", data);
    if (result?.packet_id && !this._deliveryStatuses[result.packet_id]) {
      this._deliveryStatuses = {
        ...this._deliveryStatuses,
        [result.packet_id]: { status: "pending" },
      };
    }
  }

  async _onNodeAction(e) {
    const { action, nodeId } = e.detail;
    const nodesTab = this.shadowRoot.querySelector("mesh-nodes-tab");

    if (action === "view-node") {
      this._nodeDialogId = nodeId;
      this._nodeDialogFeedback = "";
      return;
    } else if (action === "view-on-map") {
      this._mapFocusNode = { id: nodeId, ts: Date.now() };
      this._nodeDialogId = null;
      if (nodesTab) nodesTab.closeDialog();
      this._setTab("map");
      return;
    } else if (action === "send-message") {
      if (!this._dms.includes(nodeId)) {
        this._dms = [...this._dms, nodeId];
      }
      this._selectedConversation = nodeId;
      this._setTab("messages");
      this._nodeDialogId = null;
      if (nodesTab) nodesTab.closeDialog();
    } else if (action === "trace-route") {
      // Set pending state before sending
      this._pendingTraceroute = nodeId;
      this._tracerouteDialog = null;
      if (this._tracerouteTimeoutId) clearTimeout(this._tracerouteTimeoutId);
      // Start 30s timeout
      this._tracerouteTimeoutId = setTimeout(() => {
        if (this._pendingTraceroute === nodeId) {
          this._pendingTraceroute = null;
          this._tracerouteDialog = { error: true, nodeId };
        }
      }, 30000);

      const result = await this._wsCommand("meshtastic_ui/call_service", {
        service: "trace_route",
        service_data: { destination: nodeId },
      });
      if (!result?.success) {
        this._pendingTraceroute = null;
        clearTimeout(this._tracerouteTimeoutId);
        if (nodesTab) nodesTab.showFeedback(t("panel.feedback.trace_route_unavailable"));
      }
    } else if (action === "request-position") {
      this._pendingPosition = nodeId;
      const result = await this._wsCommand("meshtastic_ui/call_service", {
        service: "request_position",
        service_data: { destination: nodeId },
      });
      const msg = result?.success ? t("panel.feedback.position_request_sent") : t("panel.feedback.position_request_unavailable");
      this._pendingPosition = null;
      if (nodesTab) nodesTab.showFeedback(msg);
      if (this._nodeDialogId) this._showNodeDialogFeedback(msg);
    } else if (action === "request-nodeinfo") {
      this._pendingNodeinfo = nodeId;
      const result = await this._wsCommand("meshtastic_ui/call_service", {
        service: "request_nodeinfo",
        service_data: { destination: nodeId },
      });
      const msg = result?.success ? t("panel.feedback.nodeinfo_request_sent") : t("panel.feedback.nodeinfo_request_unavailable");
      this._pendingNodeinfo = null;
      if (nodesTab) nodesTab.showFeedback(msg);
      if (this._nodeDialogId) this._showNodeDialogFeedback(msg);
    } else if (action === "favorite" || action === "unfavorite") {
      const result = await this._wsCommand("meshtastic_ui/node_admin", {
        node_id: nodeId, action,
      });
      if (result?.success) {
        if (action === "favorite") {
          this._favoriteNodes = [...this._favoriteNodes.filter((id) => id !== nodeId), nodeId];
        } else {
          this._favoriteNodes = this._favoriteNodes.filter((id) => id !== nodeId);
        }
      }
      if (nodesTab) nodesTab.showFeedback(result?.success ? (action === "favorite" ? t("panel.feedback.added_to_favorites") : t("panel.feedback.removed_from_favorites")) : t("panel.feedback.action_failed"));
    } else if (action === "ignore" || action === "unignore") {
      const result = await this._wsCommand("meshtastic_ui/node_admin", {
        node_id: nodeId, action,
      });
      if (result?.success) {
        if (action === "ignore") {
          this._ignoredNodes = [...this._ignoredNodes.filter((id) => id !== nodeId), nodeId];
        } else {
          this._ignoredNodes = this._ignoredNodes.filter((id) => id !== nodeId);
        }
      }
      if (nodesTab) nodesTab.showFeedback(result?.success ? (action === "ignore" ? t("panel.feedback.node_ignored") : t("panel.feedback.node_unignored")) : t("panel.feedback.action_failed"));
    } else if (action === "monitor" || action === "unmonitor") {
      const result = await this._wsCommand("meshtastic_ui/set_monitored_node", {
        node_id: nodeId, monitored: action === "monitor",
      });
      if (result?.success) this._monitoredNodes = result.monitored_nodes;
      const msg = result?.success
        ? (action === "monitor" ? t("panel.feedback.entities_added") : t("panel.feedback.entities_removed"))
        : t("panel.feedback.action_failed");
      if (nodesTab) nodesTab.showFeedback(msg);
      if (this._nodeDialogId) this._showNodeDialogFeedback(msg);
    } else if (action === "remove") {
      const result = await this._wsCommand("meshtastic_ui/node_admin", {
        node_id: nodeId, action: "remove",
      });
      if (result?.success) {
        const { [nodeId]: _, ...rest } = this._nodes;
        this._nodes = rest;
        this._favoriteNodes = this._favoriteNodes.filter((id) => id !== nodeId);
        this._ignoredNodes = this._ignoredNodes.filter((id) => id !== nodeId);
        this._nodeDialogId = null;
        if (nodesTab) nodesTab.closeDialog();
      }
      if (nodesTab) nodesTab.showFeedback(result?.success ? t("panel.feedback.node_removed") : t("panel.feedback.remove_failed"));
    }
  }

  async _onWaypointCreate(e) {
    const { latitude, longitude, name, description, expire } = e.detail;
    await this._wsCommand("meshtastic_ui/send_waypoint", {
      latitude, longitude, name, description, expire,
    });
  }

  /* ── Styles ── */

  static get styles() {
    return css`
      :host {
        display: flex;
        flex-direction: column;
        height: 100%;
        background: var(--primary-background-color);
        color: var(--primary-text-color);
        box-sizing: border-box;
      }

      /* Text on the accent color must contrast with it. Some themes pair a pale
         accent with pale --text-primary-color, so pick dark or white from the
         accent's lightness. Older browsers keep the theme's own color. */
      @supports (color: oklch(from red clamp(0.2, (0.75 - l) * 1000, 1) 0 0)) {
        :host {
          --text-primary-color: oklch(from var(--primary-color) clamp(0.2, (0.75 - l) * 1000, 1) 0 0);
        }
      }

      .tabs {
        display: flex;
        align-items: center;
        border-bottom: 1px solid var(--divider-color);
        background: var(--card-background-color);
        padding: 0 16px;
        flex-shrink: 0;
      }

      .menu-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 48px;
        height: 48px;
        padding: 12px;
        margin-right: 4px;
        box-sizing: border-box;
        cursor: pointer;
        color: var(--primary-text-color);
        border: none;
        border-bottom: 2px solid transparent;
        border-radius: 50%;
        background: none;
        outline: none;
        --mdc-icon-size: 24px;
        -webkit-tap-highlight-color: transparent;
      }
      .menu-btn:active {
        background: var(--secondary-background-color);
      }

      .tab {
        padding: 12px 20px;
        cursor: pointer;
        border-bottom: 2px solid transparent;
        font-size: 14px;
        font-weight: 500;
        color: var(--secondary-text-color);
        transition: all 0.2s;
        user-select: none;
        display: flex;
        align-items: center;
        white-space: nowrap;
      }

      .tab:hover {
        color: var(--primary-text-color);
      }

      .tab.active {
        color: var(--primary-color);
        border-bottom-color: var(--primary-color);
      }

      .radio-sub-bar {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        padding: 6px 16px;
        background: var(--card-background-color);
        border-bottom: 1px solid var(--divider-color);
        flex-shrink: 0;
        box-sizing: border-box;
      }

      .sub-bar-radio-pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 4px 12px;
        background: var(--secondary-background-color);
        border: 1px solid var(--divider-color);
        border-radius: 20px;
        box-sizing: border-box;
        max-width: 100%;
      }

      .sub-bar-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
        background: #f44336;
      }
      .sub-bar-dot.connected {
        background: #4caf50;
        box-shadow: 0 0 6px rgba(76, 175, 80, 0.4);
      }
      .sub-bar-dot.disconnected {
        background: #f44336;
        box-shadow: 0 0 6px rgba(244, 67, 54, 0.4);
      }

      .sub-bar-icon {
        --mdc-icon-size: 16px;
        color: var(--secondary-text-color);
        flex-shrink: 0;
      }

      .sub-bar-select {
        background: transparent;
        border: none;
        color: var(--primary-text-color);
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        outline: none;
        padding-right: 4px;
        max-width: 340px;
        text-overflow: ellipsis;
        white-space: nowrap;
        overflow: hidden;
      }
      .sub-bar-select option {
        background: var(--card-background-color);
        color: var(--primary-text-color);
      }

      .sub-bar-label {
        font-size: 13px;
        font-weight: 600;
        color: var(--primary-text-color);
        max-width: 340px;
        text-overflow: ellipsis;
        white-space: nowrap;
        overflow: hidden;
      }

      .sub-bar-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 9px;
        background: #f44336;
        color: white;
        font-size: 10px;
        font-weight: 700;
        line-height: 1;
        box-sizing: border-box;
        flex-shrink: 0;
      }

      .sub-bar-actions {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        flex-shrink: 0;
      }

      .sub-bar-address {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        border-radius: 8px;
        background: var(--secondary-background-color);
        border: 1px solid var(--divider-color);
        font-family: var(--code-font-family, monospace);
        font-size: 12px;
        color: var(--secondary-text-color);
        white-space: nowrap;
        flex-shrink: 0;
      }
      .sub-bar-address ha-icon {
        --mdc-icon-size: 16px;
        color: var(--secondary-text-color);
      }
      .sub-bar-status {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 12px;
        color: var(--secondary-text-color);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 0;
      }
      .sub-bar-status ha-icon {
        --mdc-icon-size: 16px;
        color: var(--warning-color, #ff9800);
        flex-shrink: 0;
      }

      .sub-bar-conn-btn,
      .sub-bar-reconnect {
        padding: 4px 12px;
        border: 1px solid var(--divider-color);
        border-radius: 8px;
        background: var(--secondary-background-color);
        color: var(--primary-text-color);
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        white-space: nowrap;
        flex-shrink: 0;
        transition: opacity 0.15s, background-color 0.15s, color 0.15s, border-color 0.15s;
      }
      .sub-bar-conn-btn:hover,
      .sub-bar-reconnect:hover { opacity: 0.85; }
      .sub-bar-conn-btn:disabled,
      .sub-bar-reconnect:disabled { opacity: 0.4; cursor: not-allowed; }
      .sub-bar-conn-btn.disconnect:hover {
        background: rgba(244, 67, 54, 0.08);
        color: #f44336;
        border-color: rgba(244, 67, 54, 0.4);
      }
      .sub-bar-conn-btn.connect {
        background: var(--primary-color);
        color: var(--text-primary-color, #fff);
        border-color: var(--primary-color);
      }
      .sub-bar-conn-btn.connect:hover {
        filter: brightness(1.1);
        opacity: 1;
      }

      .spinner {
        display: inline-block; width: 12px; height: 12px;
        border: 2px solid var(--divider-color);
        border-top-color: var(--primary-color);
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }
      @keyframes spin { to { transform: rotate(360deg); } }

      .content {
        position: relative;
        z-index: 0;
        padding: 16px 16px 0;
        flex: 1;
        overflow-y: auto;
        box-sizing: border-box;
      }

      .tab-badge {
        display: inline-flex; align-items: center; justify-content: center;
        min-width: 18px; height: 18px; padding: 0 5px;
        border-radius: 9px; background: #f44336; color: white;
        font-size: 10px; font-weight: 700; margin-left: 6px;
        line-height: 1; box-sizing: border-box;
      }

      .bell-icon {
        display: flex; align-items: center; padding: 12px;
        cursor: pointer; color: var(--secondary-text-color);
        border-bottom: 2px solid transparent;
      }
      .bell-icon:hover { color: var(--primary-text-color); }

      .reconnect-banner {
        display: flex; align-items: center; justify-content: center; gap: 12px;
        padding: 10px 16px;
        background: var(--warning-color, #ff9800);
        color: #fff; font-size: 14px; font-weight: 500;
        cursor: pointer; user-select: none;
      }
      .reconnect-banner:hover { filter: brightness(1.1); }
      .reconnect-banner ha-icon { --mdc-icon-size: 18px; }

      .notification-modal {
        position: fixed; top: 0; left: 0; right: 0; bottom: 0;
        background: rgba(0,0,0,0.5); z-index: 2000;
        display: flex; align-items: center; justify-content: center;
      }
      .notification-card {
        background: var(--card-background-color); border-radius: 12px;
        width: 90%; max-width: 420px; box-shadow: 0 8px 32px rgba(0,0,0,0.3);
      }
      .notification-header {
        display: flex; align-items: center; padding: 16px 20px;
        border-bottom: 1px solid var(--divider-color);
      }
      .notification-header .title { flex: 1; font-size: 16px; font-weight: 600; }
      .notification-header .close {
        background: none; border: none; font-size: 22px;
        cursor: pointer; color: var(--secondary-text-color);
      }
      .notification-body { padding: 16px 20px; }
      .notification-field { margin-bottom: 16px; }
      .notification-field label {
        display: block; font-size: 13px; font-weight: 500;
        color: var(--secondary-text-color); margin-bottom: 6px;
      }
      .notification-field input[type="text"],
      .notification-field select {
        width: 100%; padding: 8px 12px; border: 1px solid var(--divider-color);
        border-radius: 8px; background: var(--primary-background-color);
        color: var(--primary-text-color); font-size: 14px; box-sizing: border-box;
      }
      .notification-toggle {
        display: flex; align-items: center; justify-content: space-between;
        padding: 8px 0;
      }
      .notification-toggle label { margin-bottom: 0; }
      .toggle-switch {
        position: relative; width: 44px; height: 24px; cursor: pointer;
      }
      .toggle-switch input { opacity: 0; width: 0; height: 0; }
      .toggle-slider {
        position: absolute; top: 0; left: 0; right: 0; bottom: 0;
        background: var(--divider-color); border-radius: 12px; transition: 0.2s;
      }
      .toggle-slider::before {
        content: ""; position: absolute; width: 18px; height: 18px;
        left: 3px; bottom: 3px; background: white; border-radius: 50%; transition: 0.2s;
      }
      .toggle-switch input:checked + .toggle-slider { background: var(--primary-color); }
      .toggle-switch input:checked + .toggle-slider::before { transform: translateX(20px); }
      .notification-save {
        width: 100%; padding: 10px; border: none; border-radius: 8px;
        background: var(--primary-color); color: var(--text-primary-color);
        font-size: 14px; font-weight: 600; cursor: pointer; margin-top: 8px;
      }
      .notification-save:hover { opacity: 0.9; }

      .node-dialog-backdrop {
        position: fixed; top: 0; left: 0; right: 0; bottom: 0;
        background: rgba(0,0,0,0.5); z-index: 2000;
        display: flex; align-items: center; justify-content: center;
      }
      .node-dialog-card {
        background: var(--card-background-color); border-radius: 12px;
        width: 90%; max-width: 520px; max-height: 85vh; overflow-y: auto;
        box-shadow: 0 8px 32px rgba(0,0,0,0.3);
      }
      .node-dialog-header {
        display: flex; align-items: center; padding: 16px 20px;
        border-bottom: 1px solid var(--divider-color);
      }
      .node-dialog-header .title { flex: 1; font-size: 16px; font-weight: 600; }
      .node-dialog-header .close {
        background: none; border: none; font-size: 22px;
        cursor: pointer; color: var(--secondary-text-color);
      }
      .node-dialog-body { padding: 16px 20px; }
      .node-dialog-section { margin-bottom: 16px; }
      .nd-section-title {
        font-size: 12px; font-weight: 600; text-transform: uppercase;
        color: var(--secondary-text-color); letter-spacing: 0.5px; margin-bottom: 8px;
      }
      .nd-metrics {
        display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px;
      }
      .nd-metric-label { font-size: 12px; color: var(--secondary-text-color); }
      .nd-metric-value { font-size: 18px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .node-dialog-actions {
        display: flex; flex-wrap: wrap; gap: 8px; padding: 12px 20px 16px;
        border-top: 1px solid var(--divider-color);
      }
      .nd-btn {
        padding: 8px 14px; border-radius: 8px; font-size: 13px; font-weight: 500;
        cursor: pointer; border: 1px solid var(--divider-color);
        background: var(--card-background-color); color: var(--primary-text-color);
        display: flex; align-items: center; gap: 6px;
      }
      .nd-btn:hover { opacity: 0.85; }
      .nd-btn.primary { background: var(--primary-color); color: var(--text-primary-color); border-color: var(--primary-color); }
      .nd-btn.danger { background: var(--error-color, #f44336); color: #fff; border-color: transparent; }
      .nd-fav {
        cursor: pointer; font-size: 22px; margin-right: 8px;
        color: var(--secondary-text-color); transition: color 0.15s;
      }
      .nd-fav.active { color: #ffc107; }
      .nd-fav:hover { color: #ffb300; }
      .nd-ign-badge {
        display: inline-block; padding: 1px 6px; border-radius: 8px;
        font-size: 10px; font-weight: 600; background: var(--error-color, #f44336);
        color: #fff; margin-left: 8px; vertical-align: middle;
      }
      .nd-feedback {
        padding: 8px 16px; font-size: 13px; color: var(--primary-color); font-weight: 500;
      }
      .spinner {
        display: inline-block; width: 14px; height: 14px;
        border: 2px solid var(--divider-color);
        border-top-color: var(--primary-color);
        border-radius: 50%; animation: spin 0.8s linear infinite;
        vertical-align: middle;
      }
      @keyframes spin { to { transform: rotate(360deg); } }

      .traceroute-dialog {
        position: fixed; top: 0; left: 0; right: 0; bottom: 0;
        background: rgba(0,0,0,0.5); z-index: 2000;
        display: flex; align-items: center; justify-content: center;
      }
      .traceroute-card {
        background: var(--card-background-color); border-radius: 12px;
        width: 90%; max-width: 480px; max-height: 80vh; overflow-y: auto;
        box-shadow: 0 8px 32px rgba(0,0,0,0.3);
      }
      .traceroute-header {
        display: flex; align-items: center; padding: 16px 20px;
        border-bottom: 1px solid var(--divider-color);
      }
      .traceroute-header .title { flex: 1; font-size: 16px; font-weight: 600; }
      .traceroute-header .close {
        background: none; border: none; font-size: 22px;
        cursor: pointer; color: var(--secondary-text-color);
      }
      .traceroute-body { padding: 16px 20px; }
      .route-summary {
        font-size: 13px; color: var(--secondary-text-color);
        margin-bottom: 12px; padding-bottom: 12px;
        border-bottom: 1px solid var(--divider-color);
      }
      .route-hop {
        display: flex; align-items: center; gap: 12px; padding: 10px 0;
      }
      .hop-badge {
        padding: 3px 10px; border-radius: 10px; font-size: 11px; font-weight: 600;
        white-space: nowrap; flex-shrink: 0;
      }
      .hop-badge.source { background: #4caf50; color: white; }
      .hop-badge.dest { background: var(--primary-color); color: var(--text-primary-color); }
      .hop-badge.hop { background: var(--divider-color); color: var(--primary-text-color); }
      .hop-name { flex: 1; font-size: 14px; font-weight: 500; }
      .route-link {
        display: flex; align-items: center; gap: 10px;
        padding: 2px 0 2px 8px;
      }
      .link-arrow {
        color: var(--secondary-text-color); font-size: 16px;
        width: 24px; text-align: center; flex-shrink: 0;
      }
      .link-snr-values {
        display: flex; gap: 12px; font-size: 12px;
      }
      .snr-fwd { color: #4caf50; }
      .snr-ret { color: #2196f3; }
      .traceroute-error {
        text-align: center; padding: 24px 16px; color: var(--secondary-text-color);
      }
      .traceroute-error ha-icon { --mdc-icon-size: 36px; margin-bottom: 12px; opacity: 0.5; display: block; }

      @media (max-width: 600px) {
        .tabs {
          padding: 0 4px;
          gap: 0;
          overflow-x: auto;
          scrollbar-width: none;
        }
        .tabs::-webkit-scrollbar { display: none; }
        .tab { padding: 10px 8px; font-size: 13px; flex-shrink: 0; }
        .content { padding: 8px 8px 0; }
        .bell-icon { padding: 8px; flex-shrink: 0; }
        .menu-btn { flex-shrink: 0; }
        .radio-sub-bar {
          padding: 6px 8px;
          gap: 6px;
          flex-wrap: wrap;
        }
        .sub-bar-radio-pill {
          padding: 4px 10px;
          gap: 6px;
          max-width: 100%;
        }
        .sub-bar-select,
        .sub-bar-label {
          max-width: calc(100vw - 80px);
          font-size: 13px;
        }
        .sub-bar-actions {
          gap: 6px;
          margin-left: auto;
        }
        .sub-bar-address {
          padding: 3px 6px;
          font-size: 11px;
        }
        .sub-bar-conn-btn,
        .sub-bar-reconnect {
          padding: 3px 8px;
          font-size: 11px;
        }
      }
    `;
  }

  /* ── Render ── */

  _renderRadioSubBar() {
    const radios = this._radios || [];
    if (radios.length === 0) return html``;

    const activeRadio = radios.find((r) => r.radio_id === this._selectedRadioId) || radios[0];
    const isConnected = activeRadio
      ? (activeRadio.state === "connected" || (!activeRadio.state && this._gateways?.some((g) => g.connected)))
      : true;

    const gw = (this._gateways || []).find((g) => g.radio_id === (this._selectedRadioId || activeRadio?.radio_id))
      || (this._gateways && this._gateways[0]);
    const address = activeRadio?.address || gw?.address;
    const connType = (activeRadio?.connection_type || gw?.connection_type || "").toLowerCase();

    let connIcon = "mdi:radio-handheld";
    let connTitle = "Device Address";
    if (connType === "ble" || (address && /^[0-9a-fA-F:]{17}$/.test(address))) {
      connIcon = "mdi:bluetooth";
      connTitle = "Bluetooth MAC";
    } else if (connType === "tcp" || (address && /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}/.test(address))) {
      connIcon = "mdi:ip-network";
      connTitle = "IP Address";
    } else if (connType === "serial" || (address && (address.startsWith("/") || address.startsWith("COM")))) {
      connIcon = "mdi:usb";
      connTitle = "Serial Port";
    }

    const otherUnreadCount = this._getOtherRadiosUnreadCount();

    // The backend keeps retrying on its own; show that instead of a bare
    // "Connect" that does nothing while an attempt is running.
    const trying = !isConnected && ["connecting", "reconnecting"].includes(activeRadio?.state);
    const attemptRunning = trying && activeRadio?.attempt_in_progress;
    const isBusy = this._reconnecting || this._disconnecting || attemptRunning;
    const btnLabel = this._disconnecting
      ? html`<span class="spinner"></span> ${t("radio.connection.disconnecting")}`
      : this._reconnecting || attemptRunning
      ? html`<span class="spinner"></span> ${t("radio.connection.connecting")}`
      : isConnected
      ? html`✕ ${t("radio.connection.disconnect")}`
      : trying
      ? html`↻ ${t("radio.connection.retry_now")}`
      : html`▶ ${t("radio.connection.connect")}`;

    const lastError = !isConnected ? activeRadio?.last_error : null;
    const btnTitle = isConnected
      ? t("radio.connection.disconnect_title")
      : lastError
      ? t("radio.connection.last_error", { error: lastError })
      : t("radio.connection.connect_title");

    let statusNote = this._connectNote || "";
    if (!statusNote && trying && !attemptRunning && activeRadio?.next_retry_in != null) {
      statusNote = t("radio.connection.retry_in", { seconds: activeRadio.next_retry_in });
    }

    const btnClass = `sub-bar-conn-btn ${isConnected ? "disconnect" : "connect"}`;

    const actionsHtml = html`
      <div class="sub-bar-actions">
        ${statusNote || lastError ? html`
          <span class="sub-bar-status" title=${lastError ? t("radio.connection.last_error", { error: lastError }) : ""}>
            ${lastError ? html`<ha-icon icon="mdi:alert-circle-outline"></ha-icon>` : ""}
            ${statusNote || t("radio.connection.not_reachable")}
          </span>
        ` : ""}
        ${address ? html`
          <div class="sub-bar-address" title="${connTitle}: ${address}">
            <ha-icon icon="${connIcon}"></ha-icon>
            <span>${address}</span>
          </div>
        ` : ""}
        <button
          class=${btnClass}
          ?disabled=${isBusy}
          @click=${() => this._handleConnectionToggle(null, isConnected)}
          title=${btnTitle}
        >
          ${btnLabel}
        </button>
      </div>
    `;

    if (radios.length > 1) {
      return html`
        <div class="radio-sub-bar">
          <div class="sub-bar-radio-pill" title=${t("radio.switch_radio")}>
            <span class="sub-bar-dot ${isConnected ? "connected" : "disconnected"}"></span>
            <ha-icon icon="${connIcon}" class="sub-bar-icon"></ha-icon>
            <select
              class="sub-bar-select"
              .value=${this._selectedRadioId || ""}
              @change=${(e) => this._switchRadio(e.target.value)}
              aria-label=${t("radio.switch_radio")}
            >
              ${radios.map((r) => {
                const unread = this._radioUnread?.[r.radio_id] || 0;
                const unreadSuffix = (unread > 0 && r.radio_id !== this._selectedRadioId) ? ` (${unread})` : "";
                const label = formatRadioDisplayName(r.name, r.short_name, r.title, r.last4);
                return html`
                  <option value=${r.radio_id} ?selected=${r.radio_id === this._selectedRadioId}>
                    ${label}${unreadSuffix}
                  </option>
                `;
              })}
            </select>
            ${otherUnreadCount > 0 ? html`
              <span class="sub-bar-badge" title="${t("radio.other_radio_unread")}: ${otherUnreadCount}">
                ${otherUnreadCount > 99 ? "99+" : otherUnreadCount}
              </span>
            ` : ""}
          </div>
          <div style="flex:1;"></div>
          ${actionsHtml}
        </div>
      `;
    }

    const label = formatRadioDisplayName(activeRadio.name, activeRadio.short_name, activeRadio.title, activeRadio.last4);
    return html`
      <div class="radio-sub-bar">
        <div class="sub-bar-radio-pill single-radio" title="${address || ""}">
          <span class="sub-bar-dot ${isConnected ? "connected" : "disconnected"}"></span>
          <ha-icon icon="${connIcon}" class="sub-bar-icon"></ha-icon>
          <span class="sub-bar-label">${label}</span>
        </div>
        <div style="flex:1;"></div>
        ${actionsHtml}
      </div>
    `;
  }

  render() {
    return html`
      <div class="tabs">
        ${this.narrow ? html`
          <button class="menu-btn" @click=${this._toggleMenu} aria-label=${t("panel.header.sidebar_toggle")} title=${t("panel.header.sidebar_toggle")}>
            <ha-icon icon="mdi:menu"></ha-icon>
          </button>
        ` : ""}
        ${TABS.map((tab) => {
          let unread = 0;
          if (tab === "messages") {
            const activeUnread = this._getActiveUnreadCounts();
            unread = Object.values(activeUnread).reduce((a, b) => a + b, 0);
          }
          return html`
            <div
              class="tab ${this._activeTab === tab ? "active" : ""}"
              @click=${() => this._setTab(tab)}
            >
              ${t(`panel.tabs.${tab}`)}
              ${unread > 0 ? html`<span class="tab-badge">${unread > 99 ? "99+" : unread}</span>` : ""}
            </div>
          `;
        })}
        <div style="flex:1;"></div>
        <div class="tab bell-icon" @click=${() => { this._showNotificationModal = true; }}>
          <ha-icon icon="mdi:${this._notificationPrefs.enabled ? "bell" : "bell-outline"}"
            style="--mdc-icon-size: 20px;"></ha-icon>
        </div>
      </div>
      ${this._showReconnectBanner ? html`
        <div class="reconnect-banner" @click=${() => this._handleReconnectClick()}>
          <ha-icon icon="mdi:connection"></ha-icon>
          ${this._reconnecting ? t("panel.reconnect.reconnecting") : t("panel.reconnect.connection_lost")}
        </div>
      ` : ""}
      ${this._renderRadioSubBar()}
      <div class="content">
        ${this._renderActiveTab()}
      </div>
      ${this._nodeDialogId ? this._renderNodeDetailDialog() : ""}
      ${this._tracerouteDialog ? this._renderTracerouteDialog() : ""}
      ${this._showNotificationModal ? this._renderNotificationModal() : ""}
    `;
  }

  _renderActiveTab() {
    switch (this._activeTab) {
      case "radio":
        return html`<mesh-radio-tab
          .gateways=${this._gateways}
          .timeSeries=${this._timeSeries}
          .packetTypes=${this._packetTypes}
          .chartWindow=${this._chartWindow}
          .bucketInterval=${this._tsBucketInterval || 10}
          .reconnecting=${this._reconnecting}
          .radios=${this._radios}
          .selectedRadioId=${this._selectedRadioId}
          @chart-window-change=${this._onChartWindowChange}
          @reconnect=${this._onReconnect}
        ></mesh-radio-tab>`;
      case "messages":
        return html`
          <mesh-messages-tab
            .messages=${this._messages}
            .channels=${this._channels}
            .dms=${this._dms}
            .channelNames=${this._channelNames}
            .selectedConversation=${this._selectedConversation}
            .deliveryStatuses=${this._deliveryStatuses}
            .nodes=${this._nodes}
            .unreadCounts=${this._getActiveUnreadCounts()}
            @select-conversation=${this._onSelectConversation}
            @send-message=${this._onSendMessage}
            @clear-conversation=${this._onClearConversation}
            @node-action=${this._onNodeAction}
          ></mesh-messages-tab>
        `;
      case "nodes":
        return html`
          <mesh-nodes-tab
            .nodes=${this._nodes}
            .favoriteNodes=${this._favoriteNodes}
            .ignoredNodes=${this._ignoredNodes}
            .monitoredNodes=${this._monitoredNodes}
            .localNodeId=${this._localNodeId}
            .pendingTraceroute=${this._pendingTraceroute}
            .pendingPosition=${this._pendingPosition}
            .pendingNodeinfo=${this._pendingNodeinfo}
            @node-action=${this._onNodeAction}
          ></mesh-nodes-tab>
        `;
      case "map":
        return html`<mesh-map-tab .nodes=${this._nodes} .waypoints=${this._waypoints} .traceroutes=${this._traceroutes} .localNodeId=${this._localNodeId} .focusNode=${this._mapFocusNode} .favoriteNodes=${this._favoriteNodes} @node-action=${this._onNodeAction} @waypoint-create=${this._onWaypointCreate}></mesh-map-tab>`;
      case "settings":
        return html`
          <mesh-settings-tab
            .hass=${this.hass}
            .wsCommand=${(type, data) => this._wsCommand(type, data)}
            @storage-cleared=${this._onStorageCleared}
          ></mesh-settings-tab>
        `;
      default:
        return html``;
    }
  }
  /* ── Node detail dialog (panel-level, used from map) ── */

  _closeNodeDialog() {
    this._nodeDialogId = null;
    this._nodeDialogFeedback = "";
  }

  _showNodeDialogFeedback(text) {
    this._nodeDialogFeedback = text;
    setTimeout(() => { this._nodeDialogFeedback = ""; }, 3000);
  }

  _renderNodeDetailDialog() {
    const nodeId = this._nodeDialogId;
    const node = this._nodes[nodeId] || {};
    const isFav = (this._favoriteNodes || []).includes(nodeId);
    const isIgn = (this._ignoredNodes || []).includes(nodeId);
    const isMonitored = (this._monitoredNodes || []).includes(nodeId);

    const metric = (label, value, suffix = "") => {
      const display = value != null && value !== "" ? `${value}${suffix}` : "\u2014";
      return html`
      <div>
        <div class="nd-metric-label">${label}</div>
        <div class="nd-metric-value" title="${display}">${display}</div>
      </div>
    `;
    };

    const _fmtHw = (hw) => {
      if (!hw) return null;
      return hw.replace(/_/g, " ").replace(/\b\w+/g, (w) =>
        /^\d/.test(w) || w.length <= 3 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
      );
    };

    const formatLastSeen = (iso) => {
      if (!iso) return t("common.unknown");
      try {
        const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
        if (diff < 60) return t("panel.time.just_now");
        if (diff < 3600) return t("panel.time.minutes_ago", { count: Math.floor(diff / 60) });
        if (diff < 86400) return t("panel.time.hours_ago", { count: Math.floor(diff / 3600) });
        return t("panel.time.days_ago", { count: Math.floor(diff / 86400) });
      } catch { return t("common.unknown"); }
    };
    const formatUptime = (s) => {
      s = parseInt(s, 10);
      if (isNaN(s)) return "\u2014";
      if (s < 60) return t("panel.time.uptime_seconds", { seconds: s });
      if (s < 3600) return t("panel.time.uptime_minutes", { minutes: Math.floor(s / 60) });
      if (s < 86400) return t("panel.time.uptime_hours", { hours: Math.floor(s / 3600), minutes: Math.floor((s % 3600) / 60) });
      return t("panel.time.uptime_days", { days: Math.floor(s / 86400), hours: Math.floor((s % 86400) / 3600) });
    };

    const onAction = (action) => {
      if (action === "remove" && !confirm(t("panel.node_dialog.confirm_remove", { name: node.name || nodeId }))) return;
      this._onNodeAction({ detail: { action, nodeId } });
      if (action === "send-message" || action === "remove" || action === "view-on-map") return; // dialog closed by handler
      if (["favorite", "unfavorite", "ignore", "unignore"].includes(action)) {
        this._showNodeDialogFeedback(action === "favorite" ? t("panel.feedback.added_to_favorites") : action === "unfavorite" ? t("panel.feedback.removed_from_favorites") : action === "ignore" ? t("panel.feedback.node_ignored") : t("panel.feedback.node_unignored"));
      }
    };

    return html`
      <div class="node-dialog-backdrop" @click=${(e) => { if (e.target.classList.contains("node-dialog-backdrop")) this._closeNodeDialog(); }}>
        <div class="node-dialog-card">
          <div class="node-dialog-header">
            <span class="nd-fav ${isFav ? "active" : ""}"
              @click=${() => onAction(isFav ? "unfavorite" : "favorite")}
              title="${isFav ? t("panel.node_dialog.remove_from_favorites") : t("panel.node_dialog.add_to_favorites")}"
            >${isFav ? "\u2605" : "\u2606"}</span>
            <div class="title">${node.name || nodeId}${isIgn ? html`<span class="nd-ign-badge">${t("panel.node_dialog.ignored_badge")}</span>` : ""}</div>
            <button class="close" @click=${() => this._closeNodeDialog()}>\u00D7</button>
          </div>
          <div class="node-dialog-body">
            <div class="node-dialog-section">
              <div class="nd-section-title">${t("panel.node_dialog.sections.identity")}</div>
              <div class="nd-metrics">
                ${metric(t("panel.node_dialog.metrics.node_id"), nodeId)}
                ${metric(t("panel.node_dialog.metrics.short_name"), node.short_name)}
                ${metric(t("panel.node_dialog.metrics.long_name"), node.name)}
                ${metric(t("panel.node_dialog.metrics.hardware"), _fmtHw(node.hardware_model || node.model))}
                ${metric(t("panel.node_dialog.metrics.last_seen"), formatLastSeen(node._last_seen))}
              </div>
            </div>
            <div class="node-dialog-section">
              <div class="nd-section-title">${t("panel.node_dialog.sections.radio")}</div>
              <div class="nd-metrics">
                ${metric("SNR", node.snr != null ? Math.round(node.snr * 10) / 10 : null, " dB")}
                ${metric("RSSI", node.rssi != null ? Math.round(node.rssi) : null, " dBm")}
                ${metric(t("panel.node_dialog.metrics.hops"), node.hops)}
                ${metric(t("panel.node_dialog.metrics.air_util_tx"), node.air_util_tx != null ? Math.round(node.air_util_tx * 100) / 100 : null, "%")}
                ${metric(t("panel.node_dialog.metrics.channel_util"), node.channel_utilization != null ? Math.round(node.channel_utilization * 100) / 100 : null, "%")}
              </div>
            </div>
            <div class="node-dialog-section">
              <div class="nd-section-title">${t("panel.node_dialog.sections.power")}</div>
              <div class="nd-metrics">
                ${metric(t("panel.node_dialog.metrics.battery"), node.battery != null ? Math.round(Math.min(node.battery, 100) * 100) / 100 : null, "%")}
                ${metric(t("panel.node_dialog.metrics.voltage"), node.voltage != null ? Math.round(node.voltage * 100) / 100 : null, " V")}
                ${metric(t("panel.node_dialog.metrics.uptime"), node.uptime ? formatUptime(node.uptime) : null)}
              </div>
            </div>
            ${node.temperature != null || node.humidity != null || node.pressure != null ? html`
              <div class="node-dialog-section">
                <div class="nd-section-title">${t("panel.node_dialog.sections.environment")}</div>
                <div class="nd-metrics">
                  ${metric(t("panel.node_dialog.metrics.temperature"), node.temperature != null ? Math.round(node.temperature * 10) / 10 : null, "\u00B0C")}
                  ${metric(t("panel.node_dialog.metrics.humidity"), node.humidity != null ? Math.round(node.humidity * 10) / 10 : null, "%")}
                  ${metric(t("panel.node_dialog.metrics.pressure"), node.pressure != null ? Math.round(node.pressure * 10) / 10 : null, " hPa")}
                </div>
              </div>
            ` : ""}
            ${node.latitude != null || node.longitude != null ? html`
              <div class="node-dialog-section">
                <div class="nd-section-title">${t("panel.node_dialog.sections.position")}</div>
                <div class="nd-metrics">
                  ${metric(t("panel.node_dialog.metrics.latitude"), node.latitude != null ? Math.round(node.latitude * 100000) / 100000 : null)}
                  ${metric(t("panel.node_dialog.metrics.longitude"), node.longitude != null ? Math.round(node.longitude * 100000) / 100000 : null)}
                  ${metric(t("panel.node_dialog.metrics.altitude"), node.altitude != null ? Math.round(node.altitude) : null, " m")}
                </div>
              </div>
            ` : ""}
          </div>
          <div class="node-dialog-actions">
            <button class="nd-btn primary" @click=${() => onAction("send-message")}>
              <ha-icon icon="mdi:message-text" style="--mdc-icon-size:16px;"></ha-icon> ${t("panel.node_dialog.actions.message")}
            </button>
            <button class="nd-btn"
              ?disabled=${this._pendingTraceroute === nodeId}
              @click=${() => onAction("trace-route")}>
              ${this._pendingTraceroute === nodeId
                ? html`<span class="spinner"></span> ${t("panel.node_dialog.actions.tracing")}`
                : html`<ha-icon icon="mdi:routes" style="--mdc-icon-size:16px;"></ha-icon> ${t("panel.node_dialog.actions.trace_route")}`}
            </button>
            <button class="nd-btn"
              ?disabled=${this._pendingPosition === nodeId}
              @click=${() => onAction("request-position")}>
              ${this._pendingPosition === nodeId
                ? html`<span class="spinner"></span> ${t("panel.node_dialog.actions.requesting")}`
                : html`<ha-icon icon="mdi:crosshairs-gps" style="--mdc-icon-size:16px;"></ha-icon> ${t("panel.node_dialog.actions.request_position")}`}
            </button>
            ${node.latitude != null && node.longitude != null ? html`
            <button class="nd-btn" @click=${() => onAction("view-on-map")}>
              <ha-icon icon="mdi:map-marker" style="--mdc-icon-size:16px;"></ha-icon> ${t("panel.node_dialog.actions.view_on_map")}
            </button>
            ` : ""}
            ${!node.name ? html`
            <button class="nd-btn"
              ?disabled=${this._pendingNodeinfo === nodeId}
              @click=${() => onAction("request-nodeinfo")}>
              ${this._pendingNodeinfo === nodeId
                ? html`<span class="spinner"></span> ${t("panel.node_dialog.actions.requesting")}`
                : html`<ha-icon icon="mdi:card-account-details" style="--mdc-icon-size:16px;"></ha-icon> ${t("panel.node_dialog.actions.request_info")}`}
            </button>
            ` : ""}
            ${nodeId !== this._localNodeId ? html`
            <button class="nd-btn" title=${t("panel.node_dialog.actions.ha_entities_hint")} @click=${() => onAction(isMonitored ? "unmonitor" : "monitor")}>
              <ha-icon icon="mdi:${isMonitored ? "home-minus" : "home-plus"}" style="--mdc-icon-size:16px;"></ha-icon> ${isMonitored ? t("panel.node_dialog.actions.remove_from_ha") : t("panel.node_dialog.actions.add_to_ha")}
            </button>
            ` : ""}
            <button class="nd-btn" @click=${() => onAction(isIgn ? "unignore" : "ignore")}>
              <ha-icon icon="mdi:${isIgn ? "eye" : "eye-off"}" style="--mdc-icon-size:16px;"></ha-icon> ${isIgn ? t("panel.node_dialog.actions.unignore") : t("panel.node_dialog.actions.ignore")}
            </button>
            <button class="nd-btn danger" @click=${() => onAction("remove")}>
              <ha-icon icon="mdi:delete" style="--mdc-icon-size:16px;"></ha-icon> ${t("panel.node_dialog.actions.remove")}
            </button>
            ${this._nodeDialogFeedback ? html`<span class="nd-feedback">${this._nodeDialogFeedback}</span>` : ""}
          </div>
        </div>
      </div>
    `;
  }

  /* ── Traceroute dialog ── */

  _getNodeName(nodeId) {
    if (!nodeId) return t("common.unknown");
    const node = this._nodes?.[nodeId];
    return node?.name || node?.short_name || nodeId;
  }

  _renderTracerouteDialog() {
    const data = this._tracerouteDialog;
    if (data.error) {
      const nodeName = this._getNodeName(data.nodeId);
      // One sentence with a bolded name: split the translated string on its placeholder.
      const [noResponseBefore, noResponseAfter = ""] = t("panel.traceroute.no_response").split("{name}");
      return html`
        <div class="traceroute-dialog" @click=${(e) => { if (e.target.classList.contains("traceroute-dialog")) { this._tracerouteDialog = null; } }}>
          <div class="traceroute-card">
            <div class="traceroute-header">
              <div class="title">${t("panel.traceroute.timed_out_title")}</div>
              <button class="close" @click=${() => { this._tracerouteDialog = null; }}>\u00D7</button>
            </div>
            <div class="traceroute-body">
              <div class="traceroute-error">
                <ha-icon icon="mdi:timer-sand-empty"></ha-icon>
                <div>${noResponseBefore}<strong>${nodeName}</strong>${noResponseAfter}</div>
                <div style="margin-top:8px;font-size:13px;">${t("panel.traceroute.out_of_range_hint")}</div>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    const hops = [data.to, ...(data.route || []), data.from];
    const snrFwd = data.snr_towards || [];
    const snrRet = data.snr_back || [];
    const nLinks = hops.length - 1;
    const hasReturnRoute = data.route_back?.length > 0;

    return html`
      <div class="traceroute-dialog" @click=${(e) => { if (e.target.classList.contains("traceroute-dialog")) { this._tracerouteDialog = null; } }}>
        <div class="traceroute-card">
          <div class="traceroute-header">
            <div class="title">${t("panel.traceroute.title", { source: this._getNodeName(data.to), destination: this._getNodeName(data.from) })}</div>
            <button class="close" @click=${() => { this._tracerouteDialog = null; }}>\u00D7</button>
          </div>
          <div class="traceroute-body">
            <div class="route-summary">${nLinks === 1 ? t("panel.traceroute.direct_connection") : t("panel.traceroute.intermediate_hops", { count: nLinks - 1 })}</div>
            ${hops.map((hopId, i) => {
              const label = i === 0 ? t("panel.traceroute.source") : i === hops.length - 1 ? t("panel.traceroute.destination") : t("panel.traceroute.hop", { number: i });
              const badgeClass = i === 0 ? "source" : i === hops.length - 1 ? "dest" : "hop";
              const fwd = i > 0 ? snrFwd[i - 1] : null;
              const ret = (i > 0 && !hasReturnRoute) ? snrRet[nLinks - i] : null;
              return html`
                ${i > 0 ? html`
                  <div class="route-link">
                    <div class="link-arrow">\u2193</div>
                    <div class="link-snr-values">
                      ${fwd != null ? html`<span class="snr-fwd">\u2192 TX ${fwd} dB</span>` : ""}
                      ${ret != null ? html`<span class="snr-ret">\u2190 RX ${ret} dB</span>` : ""}
                    </div>
                  </div>
                ` : ""}
                <div class="route-hop">
                  <div class="hop-badge ${badgeClass}">${label}</div>
                  <div class="hop-name">${this._getNodeName(hopId)}</div>
                </div>
              `;
            })}
            ${hasReturnRoute ? html`
              <div style="margin-top:16px;font-size:12px;font-weight:600;color:var(--secondary-text-color);text-transform:uppercase;">${t("panel.traceroute.return_route")}</div>
              ${[data.from, ...(data.route_back || []), data.to].map((hopId, i) => {
                const rhops = [data.from, ...(data.route_back || []), data.to];
                const label = i === 0 ? t("panel.traceroute.source") : i === rhops.length - 1 ? t("panel.traceroute.destination") : t("panel.traceroute.hop", { number: i });
                const badgeClass = i === 0 ? "source" : i === rhops.length - 1 ? "dest" : "hop";
                const snr = i > 0 ? snrRet[i - 1] : null;
                return html`
                  ${i > 0 ? html`
                    <div class="route-link">
                      <div class="link-arrow">\u2193</div>
                      <div class="link-snr-values">
                        ${snr != null ? html`<span class="snr-ret">${snr} dB</span>` : ""}
                      </div>
                    </div>
                  ` : ""}
                  <div class="route-hop">
                    <div class="hop-badge ${badgeClass}">${label}</div>
                    <div class="hop-name">${this._getNodeName(hopId)}</div>
                  </div>
                `;
              })}
            ` : ""}
          </div>
        </div>
      </div>
    `;
  }

  /* ── Notification modal ── */

  _renderNotificationModal() {
    const p = this._notificationPrefs;
    return html`
      <div class="notification-modal" @click=${(e) => { if (e.target.classList.contains("notification-modal")) { this._showNotificationModal = false; } }}>
        <div class="notification-card">
          <div class="notification-header">
            <div class="title">${t("panel.notifications.title")}</div>
            <button class="close" @click=${() => { this._showNotificationModal = false; }}>\u00D7</button>
          </div>
          <div class="notification-body">
            <div class="notification-field">
              <div class="notification-toggle">
                <label>${t("panel.notifications.enable")}</label>
                <label class="toggle-switch">
                  <input type="checkbox" .checked=${p.enabled}
                    @change=${(e) => { this._notificationPrefs = { ...this._notificationPrefs, enabled: e.target.checked }; }} />
                  <span class="toggle-slider"></span>
                </label>
              </div>
            </div>
            <div class="notification-field">
              <label>${t("panel.notifications.service")}</label>
              <select .value=${p.service || "persistent_notification.create"}
                @change=${(e) => { this._notificationPrefs = { ...this._notificationPrefs, service: e.target.value }; }}>
                <option value="persistent_notification.create"
                  ?selected=${p.service === "persistent_notification.create"}>persistent_notification.create</option>
                ${Object.keys(this.hass?.services?.notify || {}).map((svc) => {
                  const val = `notify.${svc}`;
                  return html`<option value=${val} ?selected=${p.service === val}>${val}</option>`;
                })}
              </select>
            </div>
            <div class="notification-field">
              <label>${t("panel.notifications.filter")}</label>
              <select .value=${p.filter || "all"}
                @change=${(e) => { this._notificationPrefs = { ...this._notificationPrefs, filter: e.target.value }; }}>
                <option value="all">${t("panel.notifications.filter_all")}</option>
                <option value="channel">${t("panel.notifications.filter_channel")}</option>
                <option value="dm">${t("panel.notifications.filter_dm")}</option>
              </select>
            </div>
            <button class="notification-save" @click=${this._saveNotificationPrefs}>${t("common.save")}</button>
          </div>
        </div>
      </div>
    `;
  }

  async _saveNotificationPrefs() {
    await this._wsCommand("meshtastic_ui/set_notification_prefs", this._notificationPrefs);
    this._showNotificationModal = false;
  }
}

customElements.define("meshtastic-ui-panel", MeshtasticUiPanel);
