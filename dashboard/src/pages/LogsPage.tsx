import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useAuth } from "../auth-context";
import { useSearchParams } from "react-router-dom";
import * as api from "../api";
import TimeRangeSelector from "../components/TimeWindowSelector";
import {
  Search,
  Radio,
  RefreshCw,
  Pause,
  Play,
  ScrollText,
  AlertCircle,
  X,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";

const PAGE_SIZE = 200;
const LIVE_BUFFER_LIMIT = 2000;
const LOG_COLUMNS = ["Timestamp", "Host", "App", "Message"];
const MIN_COLUMN_WIDTH = 64;
const logDateFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour12: false,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

export default function LogsPage() {
  const { accessToken } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [hostname, setHostname] = useState(searchParams.get("hostname") ?? "");
  const [hostSuggestions, setHostSuggestions] = useState<string[]>([]);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [activeHostIndex, setActiveHostIndex] = useState(-1);
  const [app, setApp] = useState(searchParams.get("app") ?? "");
  const [stream, setStream] = useState<"" | "stdout" | "stderr">(
    (searchParams.get("stream") as "" | "stdout" | "stderr") ?? "",
  );
  const [search, setSearch] = useState(searchParams.get("search") ?? "");
  const [range, setRange] = useState("1h");

  const [logs, setLogs] = useState<api.LogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [historyEnd, setHistoryEnd] = useState(() => new Date().toISOString());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live tail
  const [liveHost, setLiveHost] = useState<string | null>(null);
  const live = liveHost !== null;
  const [liveLogs, setLiveLogs] = useState<api.LogEntry[]>([]);
  const [connection, setConnection] = useState("Connecting…");
  const [paused, setPaused] = useState(false);
  const [buffered, setBuffered] = useState<api.LogEntry[]>([]);
  const pausedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const [columnWidths, setColumnWidths] = useState([175, 90, 100]);
  const columnDrag = useRef<{ x: number; width: number } | null>(null);
  const columnLayout = {
    "--log-column-widths": `${columnWidths.map((width) => `${width}px`).join(" ")} minmax(${MIN_COLUMN_WIDTH}px, 1fr)`,
    minWidth: columnWidths.reduce((total, width) => total + width, MIN_COLUMN_WIDTH + 68),
  } as CSSProperties;

  function resizeColumn(index: number, width: number) {
    setColumnWidths((previous) =>
      previous.map((value, column) => column === index ? Math.max(MIN_COLUMN_WIDTH, width) : value));
  }

  useEffect(() => {
    if (!accessToken) return;
    let cancelled = false;

    api.getAgents(accessToken).then((agents) => {
      if (cancelled) return;
      const hostnames = [...new Set(agents.map((agent) => agent.hostname).filter(Boolean))];
      setHostSuggestions(hostnames.sort((a, b) => a.localeCompare(b)));
    }).catch(() => {
      if (!cancelled) setHostSuggestions([]);
    });

    return () => { cancelled = true; };
  }, [accessToken]);

  // Sync URL params
  useEffect(() => {
    const p: Record<string, string> = {};
    if (hostname) p.hostname = hostname;
    if (app) p.app = app;
    if (stream) p.stream = stream;
    if (search) p.search = search;
    setSearchParams(p, { replace: true });
  }, [hostname, app, stream, search]);

  useEffect(() => {
    if (live || !accessToken) return;
    let cancelled = false;

    async function loadLogs(token: string) {
      setLoading(true);
      setError(null);
      try {
        const result = await api.getLogs(token, {
          hostname: hostname || undefined,
          app: app || undefined,
          stream: stream || undefined,
          search: search || undefined,
          range,
          to: historyEnd,
          limit: PAGE_SIZE,
          offset,
          includeTotal: true,
        });
        if (!cancelled) {
          setLogs(result.logs);
          setTotal(result.total);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load logs");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void loadLogs(accessToken);
    return () => { cancelled = true; };
  }, [accessToken, hostname, app, stream, search, range, offset, historyEnd, live]);

  useEffect(() => {
    if (!liveHost) return;
    let socket: WebSocket;
    let retry: number | undefined;
    let stopped = false;

    function connect(host: string) {
      socket = api.openLogTail(host, (entry) => {
        if (stopped || entry.hostname !== host) return;
        const update = pausedRef.current ? setBuffered : setLiveLogs;
        update((previous) => [...previous.slice(1 - LIVE_BUFFER_LIMIT), entry]);
      });
      socket.onopen = () => {
        if (!stopped) setConnection("Connected");
      };
      socket.onclose = () => {
        if (stopped) return;
        setConnection("Reconnecting…");
        retry = window.setTimeout(() => connect(host), 2000);
      };
    }

    connect(liveHost);
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      socket.close();
    };
  }, [liveHost]);

  function resetHistoryPage() {
    setOffset(0);
    setHistoryEnd(new Date().toISOString());
    setTotal(0);
  }

  function selectHostname(host: string) {
    setHostname(host);
    setHostMenuOpen(false);
    setActiveHostIndex(-1);
    resetHistoryPage();
  }

  function toggleLive() {
    if (live) {
      setLiveHost(null);
      resetHistoryPage();
      return;
    }

    const host = hostname.trim();
    if (!host || host === "*") return;
    setLiveLogs([]);
    setBuffered([]);
    setError(null);
    setConnection("Connecting…");
    pausedRef.current = false;
    setPaused(false);
    autoScrollRef.current = true;
    setHostname(host);
    setLiveHost(host);
  }

  useEffect(() => {
    if (live && autoScrollRef.current && scrollRef.current && !paused) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [live, liveLogs, paused, app, stream, search]);

  function resumeLive() {
    pausedRef.current = false;
    setPaused(false);
    setLiveLogs((previous) => [...previous, ...buffered].slice(-LIVE_BUFFER_LIMIT));
    setBuffered([]);
    autoScrollRef.current = true;
  }

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
    autoScrollRef.current = atBottom;
  }

  const matchingHosts = hostSuggestions.filter((host) =>
    host.toLowerCase().includes(hostname.trim().toLowerCase()));
  const showHostMenu = !live && hostMenuOpen && matchingHosts.length > 0;
  const activeHost = showHostMenu ? matchingHosts[activeHostIndex] : undefined;

  const searchTerm = search.toLowerCase();
  const allLogs = live
    ? liveLogs.filter((entry) =>
        (!app || entry.app === app) &&
        (!stream || entry.stream === stream) &&
        (!searchTerm || entry.line.toLowerCase().includes(searchTerm)))
    : logs;


  return (
    <div className="fade-in" style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 64px)" }}>
      {/* Header */}
      <div className="flex-between" style={{ marginBottom: 20, flexShrink: 0 }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 600, letterSpacing: "-0.02em" }}>
            Log Explorer
          </h1>
          {!live && (
            <p style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 4 }}>
              {loading ? "Loading…" : `${total.toLocaleString()} entries`}
            </p>
          )}
        </div>

        <button
          onClick={toggleLive}
          disabled={!live && (!hostname.trim() || hostname.trim() === "*")}
          title={live ? "Close this live session" : "Enter a hostname to start Live Tail"}
          className="btn btn-sm btn-secondary"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            color: live ? "var(--success)" : "var(--text-secondary)",
            borderColor: live ? "var(--success)" : undefined,
          }}
        >
          {live ? (
            <>
              <span className="live-dot" />
              Stop Live Tail
            </>
          ) : (
            <>
              <Radio size={12} />
              Live Tail
            </>
          )}
        </button>
      </div>

      {/* Filter bar */}
      <div
        className="card"
        style={{
          padding: "12px 16px",
          marginBottom: 12,
          flexShrink: 0,
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
        }}
      >
        <div style={{ position: "relative", flex: "1 1 160px" }}>
          <input
            className="input"
            placeholder="Hostname"
            aria-label="Hostname"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showHostMenu}
            aria-controls={showHostMenu ? "log-host-suggestions" : undefined}
            aria-activedescendant={activeHost ? `log-host-option-${activeHostIndex}` : undefined}
            autoComplete="off"
            disabled={live}
            value={hostname}
            onFocus={() => setHostMenuOpen(true)}
            onClick={() => setHostMenuOpen(true)}
            onBlur={() => { setHostMenuOpen(false); setActiveHostIndex(-1); }}
            onChange={(event) => {
              setHostname(event.target.value);
              setHostMenuOpen(true);
              setActiveHostIndex(-1);
              resetHistoryPage();
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && showHostMenu) {
                event.preventDefault();
                setHostMenuOpen(false);
                setActiveHostIndex(-1);
              } else if (event.key === "Enter" && activeHost) {
                event.preventDefault();
                selectHostname(activeHost);
              } else if (matchingHosts.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                const next = event.key === "ArrowDown"
                  ? Math.min(activeHostIndex + 1, matchingHosts.length - 1)
                  : activeHostIndex < 0 ? matchingHosts.length - 1 : Math.max(activeHostIndex - 1, 0);
                setHostMenuOpen(true);
                setActiveHostIndex(next);
              }
            }}
            style={{ paddingLeft: 32, fontSize: 13 }}
          />
          {showHostMenu && (
            <ul id="log-host-suggestions" className="log-host-menu" role="listbox" aria-label="Registered hostnames">
              {matchingHosts.map((host, index) => (
                <li
                  id={`log-host-option-${index}`}
                  key={host}
                  role="option"
                  aria-selected={index === activeHostIndex}
                  ref={index === activeHostIndex ? (element) => element?.scrollIntoView({ block: "nearest" }) : undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectHostname(host)}
                >
                  {host}
                </li>
              ))}
            </ul>
          )}
          <Search
            size={12}
            style={{
              position: "absolute",
              left: 10,
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--text-muted)",
            }}
          />
        </div>

        <input
          className="input"
          placeholder="App"
          value={app}
          onChange={(e) => { setApp(e.target.value); resetHistoryPage(); }}
          style={{ flex: "1 1 140px", fontSize: 13 }}
        />

        <select
          className="select"
          value={stream}
          onChange={(e) => { setStream(e.target.value as "" | "stdout" | "stderr"); resetHistoryPage(); }}
          style={{ flex: "0 0 auto" }}
        >
          <option value="">All streams</option>
          <option value="stdout">stdout</option>
          <option value="stderr">stderr</option>
        </select>

        <div style={{ position: "relative", flex: "2 1 200px" }}>
          <input
            className="input"
            placeholder="Search logs…"
            value={search}
            onChange={(e) => { setSearch(e.target.value); resetHistoryPage(); }}
            style={{ paddingLeft: 32, fontSize: 13 }}
          />
          <Search
            size={12}
            style={{
              position: "absolute",
              left: 10,
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--text-muted)",
            }}
          />
          {search && (
            <button
              onClick={() => { setSearch(""); resetHistoryPage(); }}
              aria-label="Clear log search"
              style={{
                position: "absolute",
                right: 8,
                top: "50%",
                transform: "translateY(-50%)",
                background: "none",
                border: "none",
                cursor: "pointer",
                color: "var(--text-muted)",
                display: "flex",
              }}
            >
              <X size={12} />
            </button>
          )}
        </div>

        {!live && (
          <>
            <TimeRangeSelector value={range} onChange={(v) => { setRange(v); resetHistoryPage(); }} />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={resetHistoryPage}
              disabled={loading}
              aria-label="Refresh historical logs"
            >
              <RefreshCw size={12} />
              Refresh
            </button>
          </>
        )}
      </div>

      {live && (
        <p role="status" style={{ fontSize: 12, marginBottom: 8, color: "var(--text-muted)" }}>
          {liveHost} · {connection}
        </p>
      )}

      {/* Error */}
      {!live && error && (
        <div className="alert alert-error" style={{ marginBottom: 12, flexShrink: 0 }}>
          <AlertCircle size={14} />
          {error}
        </div>
      )}

      {/* Paused banner */}
      {live && paused && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "8px 14px",
            background: "var(--warning-bg)",
            border: "1px solid rgba(240,180,41,0.2)",
            borderRadius: "var(--radius-sm)",
            marginBottom: 8,
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 12, color: "var(--warning)" }}>
            Paused · {buffered.length} new line{buffered.length !== 1 ? "s" : ""} buffered
          </span>
          <button
            className="btn btn-sm"
            onClick={resumeLive}
            style={{ color: "var(--warning)", borderColor: "var(--warning)", fontSize: 11 }}
          >
            <Play size={11} />
            Resume
          </button>
        </div>
      )}

      {/* Log viewport */}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="card"
        style={{
          flex: 1,
          overflow: "auto",
          minHeight: 0,
        }}
      >
        <div style={columnLayout}>
          <div className="log-grid log-grid-header">
            {LOG_COLUMNS.map((column, index) => (
              <div className="log-grid-heading" key={column}>
                <span className="log-grid-cell">{column}</span>
                {index < columnWidths.length && (
                  <button
                    type="button"
                    className="log-column-resize"
                    aria-label={`Resize ${column} column. Use left and right arrow keys.`}
                    onPointerDown={(event) => {
                      if (event.button !== 0) return;
                      const width = event.currentTarget.parentElement?.getBoundingClientRect().width;
                      if (width === undefined) return;
                      columnDrag.current = { x: event.clientX, width };
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={(event) => {
                      const drag = columnDrag.current;
                      if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                      resizeColumn(index, Math.round(drag.width + event.clientX - drag.x));
                    }}
                    onLostPointerCapture={() => { columnDrag.current = null; }}
                    onKeyDown={(event) => {
                      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                      const width = event.currentTarget.parentElement?.getBoundingClientRect().width;
                      if (width === undefined) return;
                      event.preventDefault();
                      resizeColumn(index, Math.round(width) + (event.key === "ArrowLeft" ? -12 : 12));
                    }}
                  />
                )}
              </div>
            ))}
          </div>

          {loading && !live && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                height: 120,
                color: "var(--text-muted)",
                fontSize: 13,
              }}
            >
              Loading logs…
            </div>
          )}

          {(live || !loading) && allLogs.length === 0 && (
            <div className="empty-state">
              <ScrollText size={36} className="empty-icon" />
              <div className="empty-title">No logs found</div>
              <p className="empty-desc">
                {live
                  ? (liveLogs.length ? "No buffered logs match the filters." : "Waiting for live log data…")
                  : "Try adjusting your filters or time range."}
              </p>
            </div>
          )}

          {allLogs.map((log, idx) => {
            const date = new Date(log.timestamp);
            const timestamp = Number.isNaN(date.getTime()) ? log.timestamp : logDateFormat.format(date);
            return (
              <div key={idx} className="log-grid log-grid-row">
                <span className="log-grid-cell" title={timestamp} style={{ color: "var(--text-muted)" }}>
                  {timestamp}
                </span>
                <span className="log-grid-cell" title={log.hostname} style={{ color: "var(--info)" }}>
                  {log.hostname}
                </span>
                <span className="log-grid-cell" title={log.app} style={{ color: "var(--text-secondary)" }}>
                  {log.app}
                </span>
                <span className="log-grid-cell" title={log.line} style={{ color: log.stream === "stderr" ? "var(--error)" : "var(--text-primary)" }}>
                  {log.line}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Pagination */}
      {!live && !error && total > PAGE_SIZE && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "10px 0",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            Showing {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total.toLocaleString()}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              disabled={loading || offset === 0}
            >
              <ChevronLeft size={12} />
              Prev
            </button>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setOffset(offset + PAGE_SIZE)}
              disabled={loading || offset + PAGE_SIZE >= total}
            >
              Next
              <ChevronRight size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Live pause button (floating) */}
      {live && !paused && (
        <div style={{ display: "flex", justifyContent: "center", padding: "8px 0", flexShrink: 0 }}>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => { pausedRef.current = true; setPaused(true); }}
          >
            <Pause size={12} />
            Pause
          </button>
        </div>
      )}
    </div>
  );
}
