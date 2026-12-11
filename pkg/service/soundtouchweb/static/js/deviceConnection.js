const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15000;

// The service sends a fresh inventory on every connection. Keep the current
// page mounted while retrying so a service outage does not force a reload.
export function connectDevices({ onMessage, onOpen, onClose }, browser = window) {
    const protocol = browser.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${browser.location.host}/api/control/ws`;
    let socket;
    let reconnectTimer;
    let backoff = RECONNECT_BASE_MS;
    let stopped = false;

    function retry() {
        onClose?.();
        if (stopped) return;
        reconnectTimer = browser.setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
    }

    function connect() {
        try {
            socket = new browser.WebSocket(url);
        } catch {
            retry();
            return;
        }
        const ws = socket;
        ws.onopen = () => {
            backoff = RECONNECT_BASE_MS;
            onOpen?.();
        };
        ws.onmessage = event => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            if (message && typeof message === 'object') onMessage(message);
        };
        ws.onclose = () => {
            detach();
            socket = undefined;
            retry();
        };
    }

    function detach() {
        if (socket) socket.onopen = socket.onmessage = socket.onclose = null;
    }

    connect();

    return () => {
        stopped = true;
        browser.clearTimeout(reconnectTimer);
        detach();
        socket?.close();
    };
}
