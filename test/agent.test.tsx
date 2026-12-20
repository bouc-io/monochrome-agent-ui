import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  onTestFinished,
} from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
  act,
  renderHook,
} from "@testing-library/react";
import { MemoryRouter, Routes, Route, useNavigate } from "react-router";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { useAgentApi, type RunDetailResponse } from "@/lib/agentApi";
import { useRunStream, streamReconnect } from "@/hooks/useRunStream";
import { AuthContext } from "@/auth/useAuth";
import { ThemeProvider } from "@/context/ThemeContext";
import { LanguageProvider } from "@/context/LanguageContext";
import { Toaster } from "@/components/ui/toaster";
import { ChatMessage } from "@/components/ChatMessage";
import { ChatInput } from "@/components/ChatInput";
import { ApprovalCard } from "@/components/ApprovalCard";
import { KeyboardShortcutsHelp } from "@/components/KeyboardShortcutsHelp";
import Index from "@/pages/Index";
import AssignmentPage from "@/pages/AssignmentPage";
import App from "@/App";

/**
 * The agent UI: its REST client (over a fake axios transport, reached through
 * axios.create since the instance is not exported), the run SSE hook (over a
 * fake fetch), and the two pages and their components.
 */

// ── fake REST transport ─────────────────────────────────────────────────────

type Reply = { status?: number; data?: unknown };
// A route may answer later (a Promise), to hold a request in flight.
type Route = (
  c: InternalAxiosRequestConfig,
) => Reply | undefined | Promise<Reply | undefined>;
const net = vi.hoisted(() => ({
  sent: [] as InternalAxiosRequestConfig[],
  routes: [] as Route[],
}));
vi.mock("axios", async (importOriginal) => {
  const real = (await importOriginal<typeof import("axios")>()).default;
  const realCreate = real.create.bind(real);
  const adapter: AxiosAdapter = async (config) => {
    net.sent.push(config);
    let reply: Reply | undefined;
    for (const route of net.routes) if ((reply = await route(config))) break;
    const { status = 200, data = {} } = reply ?? {};
    const response = { data, status, statusText: "", headers: {}, config };
    if (status >= 400) {
      throw Object.assign(new Error(`HTTP ${status}`), {
        isAxiosError: true,
        response,
        config,
      });
    }
    return response;
  };
  real.create = ((cfg?: object) =>
    realCreate({ ...cfg, adapter })) as typeof real.create;
  return { default: real };
});

const on =
  (method: string, url: string, reply: Reply): Route =>
  (c) =>
    c.method === method && c.url === url ? reply : undefined;
const body = (c?: InternalAxiosRequestConfig) =>
  c?.data ? JSON.parse(c.data as string) : undefined;
const sent = (method: string, url: string) =>
  net.sent.filter((c) => c.method === method && c.url === url);

// ── fake SSE transport ──────────────────────────────────────────────────────

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const streamOf =
  (chunks: string[], { open = false } = {}) =>
  (signal?: AbortSignal | null) => {
    const enc = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(c) {
          for (const ch of chunks) c.enqueue(enc.encode(ch));
          if (!open) c.close();
          signal?.addEventListener("abort", () => {
            try {
              c.error(new DOMException("Aborted", "AbortError"));
            } catch {
              // already closed
            }
          });
        },
      }),
      { status: 200 },
    );
  };
let streams: ((signal?: AbortSignal | null) => Response)[] = [];
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (String(url).includes("/stream")) {
    const next = streams.shift();
    if (!next) throw new TypeError("Failed to fetch");
    return next(init?.signal);
  }
  return new Response("{}", { status: 200 });
});
const streamCalls = () =>
  fetchMock.mock.calls.filter(([u]) => String(u).includes("/stream"));

// ── fixtures ────────────────────────────────────────────────────────────────

const A = "/v1/assignments";
const ASSIGNMENT = (id: string, title: string, hoursAgo = 0, extra = {}) => ({
  id,
  title,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
  metadata: {},
  user_id: "u1",
  is_archived: false,
  ...extra,
});
const T = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const MESSAGES = [
  {
    id: "m2",
    assignment_id: "a1",
    role: "assistant",
    content: "<think>why not</think>Here are flights",
    created_at: T(2),
    metadata: {},
    provenance: { run_id: "r1" },
  },
  {
    id: "m1",
    assignment_id: "a1",
    role: "user",
    content: "Find flights",
    created_at: T(1),
    metadata: null,
  },
];
const DETAIL_R1: RunDetailResponse = {
  id: "r1",
  assignment_id: "a1",
  status: "completed",
  plan: {
    goal: "Book a flight",
    steps: [
      { id: 1, description: "Search fares" },
      { id: 2, description: "" },
    ],
  },
  snapshot: { memories_count: 2 },
  created_at: T(1),
  started_at: T(1),
  ended_at: T(9),
  steps: [
    {
      id: "s0",
      run_id: "r1",
      step_index: 0,
      type: "plan",
      output: { raw_reasoning: "Plan reasoning" },
      created_at: T(3),
    },
    {
      id: "s1",
      run_id: "r1",
      step_index: 1,
      type: "execution",
      output: { content: "Exec reasoning" },
      created_at: T(4),
    },
    {
      id: "s2",
      run_id: "r1",
      step_index: 2,
      type: "execution",
      output: null,
      created_at: T(5),
    },
  ],
  tool_calls: [
    {
      id: "t1",
      run_id: "r1",
      tool_name: "web_search",
      tool_input: { q: "flights" },
      tool_output: { hits: 3 },
      status: "completed",
      created_at: T(5),
      ended_at: T(6),
      duration_ms: 12,
    },
  ],
  approval_requests: [],
  feedback: { rating: "positive" },
  prompt_tokens: 30,
  completion_tokens: 12,
  total_tokens: 42,
  llm_calls: 2,
};
const DETAIL_R2: RunDetailResponse = {
  id: "r2",
  assignment_id: "a1",
  status: "failed",
  plan: null,
  created_at: T(10),
  ended_at: T(12),
  steps: [
    {
      id: "s3",
      run_id: "r2",
      step_index: 1,
      type: "execution",
      output: { summary: "Exec summary" },
      created_at: T(11),
    },
  ],
  tool_calls: [
    {
      id: "t2",
      run_id: "r2",
      tool_name: "calculator",
      tool_input: {},
      tool_output: null,
      status: "failed",
      created_at: T(11),
    },
  ],
  approval_requests: [],
};
const USER = { sub: "u1", name: "Ada Lovelace", email: "ada@bouc.test" };
const logoutUser = vi.fn();

function standardRoutes() {
  net.routes.push(
    (c) =>
      c.method === "get" && c.url === A
        ? c.params.page === 2
          ? {
              data: {
                data: [ASSIGNMENT("a3", "Old work", 72)],
                pagination: { page: 2, limit: 20, total: 3, total_pages: 2 },
              },
            }
          : {
              data: {
                data: [
                  ASSIGNMENT("a1", "Plan trip", 0, {
                    metadata: { context: "Trip to Rome" },
                  }),
                  ASSIGNMENT("a2", "Budget", 5),
                ],
                pagination: { page: 1, limit: 20, total: 3, total_pages: 2 },
              },
            }
        : undefined,
    on("get", `${A}/a1`, { data: ASSIGNMENT("a1", "Plan trip") }),
    on("get", `${A}/a1/messages`, {
      data: { data: MESSAGES, pagination: { has_more: false } },
    }),
    on("get", `${A}/a1/runs`, {
      data: {
        data: [
          { id: "r1", status: "completed" },
          { id: "r2", status: "failed" },
          { id: "r3", status: "running" },
        ],
      },
    }),
    on("get", `${A}/a1/runs/r1`, { data: DETAIL_R1 }),
    on("get", `${A}/a1/runs/r2`, { data: DETAIL_R2 }),
    on("get", `${A}/a2`, { data: ASSIGNMENT("a2", "") }),
    on("get", `${A}/a2/messages`, { data: [] }),
    on("get", `${A}/a2/runs`, { status: 500 }),
    on("post", `${A}/a1/messages`, {
      status: 201,
      data: {
        assignment_id: "a1",
        user_message: { id: "m9" },
        run: { id: "r9", status: "queued", stream_url: "/stream" },
      },
    }),
    on("post", A, { status: 201, data: ASSIGNMENT("new1", "New one") }),
    on("get", `${A}/new1`, { data: ASSIGNMENT("new1", "New one") }),
    on("get", `${A}/new1/messages`, { data: { messages: [] } }),
    on("get", `${A}/new1/runs`, { data: { data: [] } }),
    on("post", `${A}/new1/messages`, {
      status: 201,
      data: { assignment_id: "new1", user_message: {}, run: null },
    }),
  );
}

function providers(ui: React.ReactNode, user: object | null = USER) {
  return (
    <AuthContext.Provider
      value={{ user, authTokens: { access: "tok" }, logoutUser } as never}
    >
      <ThemeProvider>
        <LanguageProvider>
          {ui}
          <Toaster />
        </LanguageProvider>
      </ThemeProvider>
    </AuthContext.Provider>
  );
}
function renderApp(path: string, state?: unknown) {
  return render(
    providers(
      <MemoryRouter initialEntries={[{ pathname: path, state }]}>
        <Routes>
          <Route path="/" element={<Index />} />
          <Route
            path="/assignments/:assignmentId"
            element={<AssignmentPage />}
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
}
const chatBox = () => screen.getByPlaceholderText(/Type a message/);
const send = (text: string) => {
  fireEvent.change(chatBox(), { target: { value: text } });
  fireEvent.keyDown(chatBox(), { key: "Enter" });
};
const lastFormButton = () => {
  const buttons = within(chatBox().closest("form")!).getAllByRole("button");
  return buttons[buttons.length - 1];
};
const RUN9 = `${A}/a1/runs/r9`;

/** Holds a request until `release` is called with the reply it should get. */
function held(method: string, url: string) {
  let release!: (reply: Reply) => void;
  const reply = new Promise<Reply>((r) => (release = r));
  const route: Route = (c) =>
    c.method === method && c.url === url ? reply : undefined;
  return { route, release };
}

beforeEach(() => {
  net.sent = [];
  net.routes = [];
  streams = [];
  // Reconnect at once in tests; the policy itself is covered in useRunStream.
  Object.assign(streamReconnect, {
    attempts: 5,
    baseDelayMs: 0,
    maxDelayMs: 0,
  });
  fetchMock.mockClear();
  logoutUser.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  localStorage.clear();
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ── agentApi ────────────────────────────────────────────────────────────────

describe("useAgentApi", () => {
  const hook = () =>
    renderHook(() => useAgentApi(), {
      wrapper: ({ children }) => providers(children),
    }).result.current;

  it("needs the auth provider", () => {
    const quiet = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener("error", quiet);
    onTestFinished(() => window.removeEventListener("error", quiet));
    expect(() => renderHook(() => useAgentApi())).toThrow(
      /within AuthProvider/,
    );
  });

  it("accepts every list shape the server has used", async () => {
    const api = hook();
    const a = ASSIGNMENT("a1", "x");
    net.routes.push(on("get", A, { data: [a] }));
    let r = await api.getAllAssignments({ page: 2, limit: 5 });
    expect(r.pagination).toEqual({
      page: 2,
      limit: 5,
      total: 1,
      total_pages: 1,
    });
    expect(net.sent[0].params).toEqual({
      page: 2,
      limit: 5,
      sort: "updated_at",
      order: "desc",
    });
    net.routes.unshift(
      on("get", A, { data: { assignments: [a], total: 9, total_pages: 3 } }),
    );
    r = await api.getAllAssignments();
    expect(r.pagination).toEqual({
      page: 1,
      limit: 1,
      total: 9,
      total_pages: 3,
    });
    net.routes.unshift(on("get", A, { data: {} }));
    r = await api.getAllAssignments();
    expect(r.assignments).toEqual([]);

    net.routes.push(
      on("post", `${A}/similar`, { data: { assignments: [a] } }),
      on("get", `${A}/a1/messages`, { data: { messages: MESSAGES } }),
    );
    expect(
      await api.findSimilarAssignments({ reference_assignment_id: "a1" }),
    ).toHaveLength(1);
    const m = await api.getMessagesByAssignment("a1");
    expect(m.pagination).toEqual({ has_more: false });
    expect(m.messages[0]).toMatchObject({ id: "m2", run_id: "r1" });
    expect(m.messages[1]).toMatchObject({ metadata: {}, run_id: undefined });
  });

  it("maps an assignment with defaults", async () => {
    net.routes.push(
      on("get", `${A}/a9`, {
        data: { id: "a9", title: "t", created_at: T(0), updated_at: T(0) },
      }),
      on("post", `${A}/similar`, { data: [] }),
    );
    const api = hook();
    expect(await api.getAssignmentById("a9")).toMatchObject({
      message_count: 0,
      metadata: {},
      settings: {},
      is_archived: false,
    });
    expect(
      await api.findSimilarAssignments({ reference_assignment_id: "a9" }),
    ).toEqual([]);
  });

  it("covers the remaining calls", async () => {
    standardRoutes();
    net.routes.push(
      on("patch", `${A}/a1`, { data: ASSIGNMENT("a1", "Renamed") }),
      on("post", `${A}/similar`, { data: { data: [ASSIGNMENT("a2", "b")] } }),
      on("get", `${A}/a1/messages/m1`, { data: MESSAGES[1] }),
      on("get", `${A}/a1/summary`, { data: { summary: "short" } }),
      on("get", "/v1/tools", { data: { tools: [{ name: "echo" }] } }),
      on("post", `${A}/a1/runs`, { data: { stream_url: "/s" } }),
      on("get", `${A}/a1/runs/r1/approvals`, {
        data: { data: [{ id: "ap" }] },
      }),
      on("get", "/v1/usage", { data: { totals: {} } }),
      on("get", "/v1/usage/assignments/a1", { data: { run_count: 1 } }),
    );
    const api = hook();
    expect((await api.createAssignment({ title: "n" })).id).toBe("new1");
    expect((await api.updateAssignment("a1", { title: "R" })).title).toBe(
      "Renamed",
    );
    await api.deleteAssignment("a1");
    await api.archiveAssignment("a1");
    await api.unarchiveAssignment("a1");
    expect(
      await api.findSimilarAssignments({ reference_assignment_id: "a1" }),
    ).toHaveLength(1);
    expect((await api.getMessageById("a1", "m1")).role).toBe("user");
    expect((await api.createMessage("a1", { content: "x" })).run.id).toBe("r9");
    await api.deleteMessage("a1", "m1");
    expect(await api.getAssignmentSummary("a1")).toBe("short");
    expect(await api.getAvailableTools()).toEqual([{ name: "echo" }]);
    expect((await api.createRun("a1")).stream_url).toBe("/s");
    expect((await api.getRunStatus("a1", "r1")).status).toBe("completed");
    expect((await api.listRuns("a1")).data).toHaveLength(3);
    expect(net.sent.at(-1)!.params).toEqual({ page: 1, limit: 10 });
    expect((await api.getRunDetail("a1", "r1")).id).toBe("r1");
    await api.cancelRun("a1", "r1");
    await api.approveRun("a1", "r1", {
      approval_request_id: "ap",
      approved: false,
      reason: "no",
    });
    await api.submitRunFeedback("a1", "r1", "positive");
    expect(await api.getRunApprovals("a1", "r1")).toEqual([{ id: "ap" }]);
    expect(api.getRunStreamUrl("a1", "r1")).toBe(`${A}/a1/runs/r1/stream`);
    expect(api.getRunStreamHeaders()).toEqual({ Authorization: "Bearer tok" });
    expect(await api.getUserUsage()).toEqual({ totals: {} });
    expect((await api.getAssignmentUsage("a1")).run_count).toBe(1);
    expect(sent("post", `${A}/a1/archive`)).toHaveLength(1);
    expect(sent("post", `${A}/a1/unarchive`)).toHaveLength(1);
    expect(body(sent("post", `${A}/a1/runs/r1/approve`)[0])).toEqual({
      approval_request_id: "ap",
      approved: false,
      reason: "no",
    });
  });

  it("retries with backoff, then gives up", async () => {
    const api = hook();
    vi.useFakeTimers();
    net.routes.push(on("get", "/v1/tools", { status: 503 }));
    const p = api.getAvailableTools();
    const settled = expect(p).rejects.toThrow("HTTP 503");
    await vi.advanceTimersByTimeAsync(3000);
    await settled;
    expect(sent("get", "/v1/tools")).toHaveLength(3);
  });

  it("sends no Authorization header without a token", () => {
    const bare = renderHook(() => useAgentApi(), {
      wrapper: ({ children }) => (
        <AuthContext.Provider value={{ authTokens: null } as never}>
          {children}
        </AuthContext.Provider>
      ),
    }).result.current;
    expect(bare.getRunStreamHeaders()).toEqual({});
  });
});

// ── useRunStream ────────────────────────────────────────────────────────────

describe("useRunStream", () => {
  const cb = {
    onCancel: vi.fn(),
    onMessageCreated: vi.fn(),
    onStepReasoning: vi.fn(),
    onRunCompleted: vi.fn(),
    onRunFailed: vi.fn(),
  };
  const headers = { Authorization: "Bearer tok" };
  beforeEach(() => {
    for (const f of Object.values(cb)) f.mockReset();
  });
  const mount = (url: string | null = "/s1/stream") =>
    renderHook(
      ({ streamUrl }) =>
        useRunStream({ streamUrl, streamHeaders: headers, ...cb }),
      { initialProps: { streamUrl: url } },
    );

  it("folds every event into state", async () => {
    streams.push(
      streamOf([
        frame("run.status", { status: "running" }),
        frame("run.snapshot", { memories_count: 1 }),
        frame("plan.created", {
          goal: "G",
          steps: [
            { step_index: 1, title: "Search" },
            { id: 2, desc: "Compare" },
            { id: 3, name: "Pick" },
            { id: 4 },
            { id: 5, description: "Book" },
          ],
        }),
        frame("step.reasoning", { step_index: 1, content: "deep" }),
        frame("step.reasoning", { step_index: 2, summary: "short" }),
        frame("step.reasoning", { step_index: 3 }),
        frame("token", { thinking: "hm" }),
        frame("token", { token: "Ans" }),
        frame("token", {}),
        frame("tool.call", {
          id: "tc1",
          tool_name: "web_search",
          args: { q: 1 },
        }),
        frame("tool.call", { tool_name: "calc" }),
        frame("tool.result", {
          id: "tc1",
          tool_name: "web_search",
          success: true,
          output_summary: "3 hits",
          duration_ms: 4,
        }),
        frame("tool.result", { tool_name: "calc", success: false }),
        frame("run.usage", { total_tokens: 7 }),
        frame("tool.approval_resolved", { approved: true }),
        frame("tool.approval_required", {
          approval_request_id: "ap1",
          tool_name: "http_request",
        }),
        frame("tool.approval_resolved", { approved: false, reason: "no" }),
        frame("plan.updated", {
          steps: [{ step_index: 1 }, { id: 2, description: "Two" }],
        }),
        `data: ${JSON.stringify({ type: "distill.triggered" })}\n\n`,
        frame("weird", {}),
        "data: {broken\n\n",
        frame("message.created", { id: "m5", content: "Done" }),
        frame("run.completed", {
          token_usage: { total_tokens: 9, llm_calls: 1 },
        }),
      ]),
    );
    const { result } = mount();
    await waitFor(() => expect(result.current.status).toBe("completed"));
    const r = result.current;
    expect(fetchMock.mock.calls[0][1]!.headers).toMatchObject(headers);
    expect(r.plan).toEqual({
      goal: "",
      steps: [
        { id: 1, description: "Step 1" },
        { id: 2, description: "Two" },
      ],
    });
    expect(r.tokens).toBe("Ans");
    expect(r.thinkingTokens).toBe("hm");
    expect(r.toolCalls.map((t) => [t.tool_name, t.status])).toEqual([
      ["web_search", "completed"],
      ["calc", "failed"],
    ]);
    expect(r.currentStepIndex).toBe(2);
    expect(r.runTokenUsage).toEqual({ total_tokens: 9, llm_calls: 1 });
    expect(r.pendingApproval).toMatchObject({
      tool_name: "http_request",
      tool_args: {},
      resolved: true,
      approved: false,
      reason: "no",
    });
    expect(r.isConnected).toBe(false);
    expect(cb.onStepReasoning.mock.calls).toEqual([
      [1, "deep"],
      [2, "short"],
      [3, ""],
    ]);
    expect(cb.onMessageCreated).toHaveBeenCalledWith("m5", "Done");
    expect(cb.onRunCompleted).toHaveBeenCalled();
    expect(r.activityLog.map((a) => a.type)).toContain("distill");
  });

  it("builds placeholder steps from a step count", async () => {
    streams.push(
      streamOf([
        frame("plan.created", { goal: "G", steps_count: 2 }),
        frame("plan.created", {}),
        frame("run.usage", {
          prompt_tokens: 1,
          completion_tokens: 2,
          total_tokens: 3,
          llm_calls: 1,
        }),
        frame("run.completed", {}),
      ]),
    );
    const { result } = mount();
    await waitFor(() => expect(result.current.status).toBe("completed"));
    expect(result.current.plan).toEqual({ goal: "", steps: [] });
    expect(result.current.runTokenUsage?.total_tokens).toBe(3);
  });

  it.each([
    [{ error: "boom" }, "boom"],
    [{}, "Run failed"],
  ])("reports run.failed (%o)", async (data, message) => {
    streams.push(streamOf([frame("run.failed", data)]));
    const { result } = mount();
    await waitFor(() => expect(result.current.status).toBe("failed"));
    expect(result.current.error).toBe(message);
    expect(cb.onRunFailed).toHaveBeenCalledWith(message);
  });

  it("reports run.cancelled", async () => {
    streams.push(streamOf([frame("run.cancelled", { run_id: "r" })]));
    const { result } = mount();
    await waitFor(() => expect(result.current.status).toBe("cancelled"));
  });

  it.each([
    [
      "an HTTP error",
      () => new Response("", { status: 500, statusText: "Oops" }),
      "SSE connection failed: 500 Oops",
    ],
    [
      "a body-less response",
      () => ({ ok: true, body: null }) as unknown as Response,
      "No readable stream available",
    ],
    [
      "an empty error",
      () => {
        throw new Error("");
      },
      "Stream connection lost",
    ],
  ])("reports %s", async (_c, make, message) => {
    streamReconnect.attempts = 0;
    streams.push(make);
    const { result } = mount();
    await waitFor(() => expect(result.current.error).toBe(message));
  });

  it("reports a network failure", async () => {
    const { result } = mount();
    await waitFor(() => expect(result.current.error).toBe("Failed to fetch"));
  });

  it("reconnects a dropped stream with Last-Event-ID, then finishes", async () => {
    streams.push(
      streamOf([`id: 3\n${frame("run.status", { status: "running" })}`]),
      streamOf([`id: 4\n${frame("run.completed", {})}`]),
    );
    const { result } = mount();
    await waitFor(() => expect(result.current.status).toBe("completed"));
    const calls = streamCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0][1]!.headers).not.toHaveProperty("Last-Event-ID");
    expect(calls[1][1]!.headers).toMatchObject({
      "Last-Event-ID": "3",
      ...headers,
    });
    expect(result.current.isConnected).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("retries a 5xx, but not a 4xx", async () => {
    streams.push(
      () => new Response("", { status: 503, statusText: "Busy" }),
      () => new Response("", { status: 404, statusText: "Gone" }),
    );
    const { result } = mount();
    await waitFor(() =>
      expect(result.current.error).toBe("SSE connection failed: 404 Gone"),
    );
    expect(streamCalls()).toHaveLength(2);
  });

  it("gives up after the last attempt", async () => {
    streamReconnect.attempts = 2;
    const { result } = mount();
    await waitFor(() => expect(result.current.error).toBe("Failed to fetch"));
    expect(streamCalls()).toHaveLength(3);
  });

  it("waits longer before each retry, up to the cap", async () => {
    Object.assign(streamReconnect, { baseDelayMs: 10, maxDelayMs: 25 });
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const { result } = mount();
    await waitFor(() => expect(result.current.error).toBe("Failed to fetch"));
    const delays = timeout.mock.calls
      .map(([, ms]) => ms)
      .filter((ms) => ms === 10 || ms === 20 || ms === 25);
    expect(delays).toEqual([10, 20, 25, 25, 25]);
  });

  it("stops waiting when the stream is closed during a backoff", async () => {
    Object.assign(streamReconnect, { baseDelayMs: 60_000, maxDelayMs: 60_000 });
    const { result, rerender } = mount();
    await waitFor(() => expect(streamCalls()).toHaveLength(1));
    rerender({ streamUrl: null });
    await waitFor(() => expect(result.current.isConnected).toBe(false));
    expect(streamCalls()).toHaveLength(1);
    expect(result.current.error).toBeNull();
  });

  it("disconnects when the URL clears, and separates runs in the log", async () => {
    streams.push(
      streamOf([frame("run.status", { status: "running" })], { open: true }),
      streamOf([frame("run.completed", {})]),
    );
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.isConnected).toBe(true));
    rerender({ streamUrl: null });
    await waitFor(() => expect(result.current.isConnected).toBe(false));
    rerender({ streamUrl: "/s2/stream" });
    await waitFor(() => expect(result.current.status).toBe("completed"));
    expect(
      result.current.activityLog.some((a) => a.data.event === "run_separator"),
    ).toBe(true);
  });

  it("cancels through the callback, swallowing its failure", async () => {
    const { result } = mount(null);
    cb.onCancel.mockRejectedValueOnce(new Error("nope"));
    await act(() => result.current.cancel());
    expect(cb.onCancel).toHaveBeenCalled();
  });

  it("hydrates finished runs, and resets", () => {
    const { result } = mount(null);
    act(() => result.current.resolvePendingApproval(true));
    expect(result.current.pendingApproval).toBeNull();
    act(() => result.current.hydrate(DETAIL_R1));
    let r = result.current;
    expect(r.status).toBe("completed");
    expect(r.plan?.steps[1].description).toBe("Step 2");
    expect(r.currentStepIndex).toBe(2);
    expect(r.runTokenUsage).toEqual({
      prompt_tokens: 30,
      completion_tokens: 12,
      total_tokens: 42,
      llm_calls: 2,
    });
    expect(r.activityLog.map((a) => a.type)).toEqual([
      "status",
      "status",
      "snapshot",
      "reasoning",
      "status",
      "reasoning",
      "tool_call",
      "tool_result",
      "message",
      "status",
    ]);

    act(() =>
      result.current.hydrate({
        ...DETAIL_R2,
        status: "running",
        plan: { goal: "g", steps: [{ id: 1, description: "" }] },
        steps: [...DETAIL_R2.steps, { ...DETAIL_R1.steps[0], output: {} }],
      }),
    );
    r = result.current;
    expect(r.currentStepIndex).toBe(1);
    expect(r.toolCalls.map((t) => t.status)).toEqual(["completed", "failed"]);

    act(() => result.current.resetAll());
    expect(result.current.activityLog).toEqual([]);
    expect(result.current.status).toBeNull();
  });
});

// ── components ──────────────────────────────────────────────────────────────

describe("ApprovalCard", () => {
  const request = {
    approval_request_id: "ap1",
    tool_name: "http_request",
    tool_args: { url: "https://x" },
    resolved: false,
  };
  const show = (onApprove = vi.fn().mockResolvedValue(undefined)) => {
    const onResolved = vi.fn();
    render(
      <ApprovalCard
        request={request}
        assignmentId="a1"
        runId="r1"
        onApprove={onApprove}
        onResolved={onResolved}
      />,
    );
    return { onApprove, onResolved };
  };

  it("shows the arguments and approves", async () => {
    const { onApprove, onResolved } = show();
    expect(screen.getByText("Approval Required")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Show arguments"));
    expect(screen.getByText(/https:\/\/x/)).toBeInTheDocument();
    fireEvent.click(screen.getByText("Hide arguments"));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull(),
    );
    expect(onApprove).toHaveBeenCalledWith("ap1", true);
    expect(onResolved).toHaveBeenCalledWith(true);
    // `request` still says unresolved: the card shows its own decision.
    expect(screen.getByText(/Approved:/)).toBeInTheDocument();
    expect(screen.queryByText(/Rejected:/)).toBeNull();
  });

  it("rejects with a reason, after a cancelled attempt", async () => {
    const { onApprove, onResolved } = show();
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    fireEvent.change(
      screen.getByPlaceholderText("Reason for rejection (optional)"),
      { target: { value: "too risky" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm Rejection" }));
    expect(await screen.findByText(/Rejected:/)).toBeInTheDocument();
    expect(screen.getByText(/too risky/)).toBeInTheDocument();
    expect(onApprove).toHaveBeenCalledWith("ap1", false, "too risky");
    expect(onResolved).toHaveBeenCalledWith(false, "too risky");
  });

  it("shows submission failures", async () => {
    show(vi.fn().mockRejectedValue(new Error("down")));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(
      await screen.findByText("Failed to submit approval. Please try again."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Rejection" }));
    expect(
      await screen.findByText("Failed to submit rejection. Please try again."),
    ).toBeInTheDocument();
  });

  it("renders an already resolved rejection with its reason, and no args", () => {
    render(
      <ApprovalCard
        request={{
          ...request,
          tool_args: {},
          resolved: true,
          approved: false,
          reason: "policy",
        }}
        assignmentId="a1"
        runId="r1"
        onApprove={vi.fn()}
        onResolved={vi.fn()}
      />,
    );
    expect(screen.getByText(/Rejected:/)).toBeInTheDocument();
    expect(screen.getByText(/policy/)).toBeInTheDocument();
  });
});

describe("ChatMessage", () => {
  const FEEDBACK = `${A}/a1/runs/r1/feedback`;
  const show = (props: Partial<React.ComponentProps<typeof ChatMessage>>) =>
    render(
      providers(
        <ChatMessage
          message="<think>hidden</think>**Bold** answer"
          isBot
          runId="r1"
          assignmentId="a1"
          timestamp={new Date()}
          {...props}
        />,
      ),
    );

  it("hides the reasoning and copies, reporting a failed copy", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    show({});
    expect(screen.queryByText("hidden")).toBeNull();
    expect(screen.getByText("Bold").tagName).toBe("STRONG");
    fireEvent.click(screen.getByRole("button", { name: "Copy AI message" }));
    expect(
      await screen.findByText("Message copied to clipboard"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy AI message" }));
    expect(
      await screen.findByText("Failed to copy message"),
    ).toBeInTheDocument();
  });

  it("sends run feedback, with and without a comment", async () => {
    show({ initialFeedback: "negative" });
    fireEvent.click(screen.getByRole("button", { name: "Good response" }));
    await waitFor(() => expect(sent("post", FEEDBACK)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Bad response" }));
    fireEvent.change(
      screen.getByPlaceholderText("What went wrong? (optional)"),
      { target: { value: "off topic" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(sent("post", FEEDBACK)).toHaveLength(2));
    expect(body(sent("post", FEEDBACK)[1])).toEqual({
      rating: "negative",
      comment: "off topic",
    });
    fireEvent.click(screen.getByRole("button", { name: "Bad response" }));
    fireEvent.click(await screen.findByRole("button", { name: "Skip" }));
    await waitFor(() => expect(sent("post", FEEDBACK)).toHaveLength(3));
  });

  it("survives feedback failures", async () => {
    net.routes.push(on("post", FEEDBACK, { status: 500 }));
    show({});
    fireEvent.click(screen.getByRole("button", { name: "Good response" }));
    await waitFor(() => expect(sent("post", FEEDBACK)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Bad response" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(sent("post", FEEDBACK)).toHaveLength(2));
    fireEvent.click(await screen.findByRole("button", { name: "Skip" }));
    await waitFor(() => expect(sent("post", FEEDBACK)).toHaveLength(3));
  });

  it("skips feedback without a run, and offers resubmit on user messages", () => {
    const onResubmit = vi.fn();
    const { unmount } = show({ runId: undefined });
    fireEvent.click(screen.getByRole("button", { name: "Good response" }));
    fireEvent.click(screen.getByRole("button", { name: "Bad response" }));
    expect(net.sent).toHaveLength(0);
    unmount();
    show({ isBot: false, message: "Mine", onResubmit, timestamp: undefined });
    fireEvent.click(screen.getByRole("button", { name: "Resubmit message" }));
    expect(onResubmit).toHaveBeenCalled();
  });
});

describe("ChatInput", () => {
  it("sends, clears, and stops", () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    const { rerender } = render(providers(<ChatInput onSend={onSend} />));
    fireEvent.keyDown(chatBox(), { key: "Enter" });
    fireEvent.change(chatBox(), { target: { value: "a" } });
    fireEvent.keyDown(chatBox(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(chatBox(), { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenLastCalledWith("a");
    fireEvent.change(chatBox(), { target: { value: "b" } });
    fireEvent.keyDown(chatBox(), { key: "Escape" });
    expect(chatBox()).toHaveValue("");
    fireEvent.change(chatBox(), { target: { value: "c" } });
    fireEvent.submit(chatBox().closest("form")!);
    expect(onSend).toHaveBeenLastCalledWith("c");

    rerender(
      providers(<ChatInput onSend={onSend} isStreaming onStop={onStop} />),
    );
    fireEvent.click(lastFormButton());
    expect(onStop).toHaveBeenCalled();
  });

  it("opens the file picker from the attach menu", () => {
    const click = vi
      .spyOn(HTMLInputElement.prototype, "click")
      .mockImplementation(() => {});
    render(providers(<ChatInput onSend={vi.fn()} />));
    fireEvent.keyDown(
      screen.getByRole("button", { name: "Add files or photos" }),
      { key: "Enter" },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach" }));
    expect(click).toHaveBeenCalled();
    const file = document.querySelector('input[type="file"]')!;
    fireEvent.change(file, { target: { files: [new File(["x"], "a.txt")] } });
    fireEvent.change(file, { target: { files: [] } });
  });
});

describe("KeyboardShortcutsHelp", () => {
  it("lists the shortcuts and closes", async () => {
    const onClose = vi.fn();
    render(providers(<KeyboardShortcutsHelp isOpen onClose={onClose} />));
    expect(screen.getByText("Ctrl + N")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});

// ── pages ───────────────────────────────────────────────────────────────────

describe("AssignmentPage", () => {
  beforeEach(standardRoutes);

  it("loads the assignment, its messages, and its finished runs", async () => {
    renderApp("/assignments/a1");
    expect(
      await screen.findByRole("heading", { name: "Plan trip" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Find flights")).toBeInTheDocument();
    expect(screen.getByText("Here are flights")).toBeInTheDocument();
    // Reasoning from the message and from the run steps, deduplicated.
    expect(await screen.findByText("Plan reasoning")).toBeInTheDocument();
    expect(screen.getByText("why not")).toBeInTheDocument();
    expect(screen.getByText("Exec summary")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("42 tokens · 2 calls")).toBeInTheDocument();
    expect(sent("get", `${A}/a1/runs/r3`)).toHaveLength(0);

    // The plan pops out and folds back.
    fireEvent.click(screen.getByRole("button", { name: /^Plan/ }));
    expect(screen.getByText("Book a flight")).toBeInTheDocument();
    expect(screen.getAllByText("✓")).toHaveLength(2);
    const header = screen.getByText("📋 Plan").closest("div")!.parentElement!;
    fireEvent.click(within(header).getByRole("button"));
    expect(screen.queryByText("Book a flight")).toBeNull();

    // The activity tab replays the runs.
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Activity/ }));
    expect(
      await screen.findByText("Tool call: web_search"),
    ).toBeInTheDocument();
    expect(screen.getByText("Tool result: web_search ✓")).toBeInTheDocument();
    expect(screen.getByText("Tool result: calculator ✗")).toBeInTheDocument();
    expect(screen.getByText("Context loaded (2 memories)")).toBeInTheDocument();
    expect(screen.getByText("Message created (assistant)")).toBeInTheDocument();
    fireEvent.click(screen.getAllByText("Show details")[0]);
    fireEvent.click(screen.getAllByText("Show reasoning")[0]);
  });

  it("searches the messages", async () => {
    renderApp("/assignments/a1");
    await screen.findByText("Find flights");
    fireEvent.click(screen.getByTitle("Search messages"));
    const box = screen.getByPlaceholderText("Search...");
    fireEvent.change(box, { target: { value: "flights" } });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    const controls = box.parentElement!;
    const [prev, next, close] = within(controls).getAllByRole("button");
    fireEvent.click(next);
    fireEvent.click(prev);
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(prev).toBeDisabled();
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.keyDown(box, { key: "x" });
    fireEvent.click(close);
    expect(screen.queryByPlaceholderText("Search...")).toBeNull();
    fireEvent.click(screen.getByTitle("Search messages"));
    fireEvent.keyDown(screen.getByPlaceholderText("Search..."), {
      key: "Escape",
    });
    expect(screen.queryByPlaceholderText("Search...")).toBeNull();
  });

  it("sends a message and streams the run into the page", async () => {
    streams.push(
      streamOf([
        frame("run.status", { status: "running" }),
        frame("run.snapshot", {
          memories_count: 1,
          memories: [{ id: "mem1", content: "likes aisle seats" }],
        }),
        frame("plan.created", {
          goal: "Find",
          steps: [{ id: 1, description: "Look" }],
        }),
        frame("step.reasoning", {
          step_index: 1,
          content: "<think>first</think><think>second</think>",
        }),
        frame("step.reasoning", { step_index: 2, content: "plain thought" }),
        frame("tool.call", {
          id: "tc",
          tool_name: "web_search",
          args: { q: "x" },
        }),
        frame("tool.result", {
          id: "tc",
          tool_name: "web_search",
          success: true,
          output_summary: "found 3",
        }),
        frame("distill.triggered", {}),
        frame("message.created", {
          message_id: "m10",
          content: "<think>x</think>Final answer",
        }),
        frame("message.created", {
          message_id: "m11",
          content: "<think>only</think>",
        }),
        frame("message.created", { message_id: "m12" }),
        frame("run.completed", {
          token_usage: { total_tokens: 1500, llm_calls: 1 },
        }),
      ]),
    );
    renderApp("/assignments/a1");
    // Let the run history land first: it replaces the reasoning list.
    await screen.findByText("Plan reasoning");
    send("Book it");
    expect(await screen.findByText("Final answer")).toBeInTheDocument();
    const [url, init] = streamCalls()[0];
    expect(url).toBe(`${RUN9}/stream`);
    expect((init!.headers as Record<string, string>).Authorization).toBe(
      "Bearer tok",
    );
    expect(body(sent("post", `${A}/a1/messages`)[0])).toMatchObject({
      content: "Book it",
      role: "user",
      options: { stream: true, client_type: "web" },
    });
    expect(screen.getByText(/^first\s+second$/)).toBeInTheDocument();
    expect(screen.getByText("plain thought")).toBeInTheDocument();
    expect(screen.getByText("1,500 tokens · 1 call")).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByRole("tab", { name: /Activity/ }));
    expect(
      await screen.findByText("Run completed · 1,500 tokens (1 LLM calls)"),
    ).toBeInTheDocument();
    expect(screen.getByText("found 3")).toBeInTheDocument();
    expect(
      screen.getByText("Memory distillation triggered"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText("Show memories used"));
    expect(screen.getByText("likes aisle seats")).toBeInTheDocument();
  });

  it("shows streaming tokens and running tools, and stops the run", async () => {
    net.routes.push(on("post", `${RUN9}/cancel`, { status: 202 }));
    streams.push(
      streamOf(
        [
          frame("token", { thinking: "mulling" }),
          frame("tool.call", {
            id: "tc",
            tool_name: "fetch_page",
            args: { u: 1 },
          }),
          frame("token", { token: "Partial reply" }),
        ],
        { open: true },
      ),
    );
    renderApp("/assignments/a1");
    await screen.findByText("Find flights");
    send("Go");
    expect(await screen.findByText("Partial reply")).toBeInTheDocument();
    expect(screen.getByText("Thinking...")).toBeInTheDocument();
    expect(screen.getByText("mulling")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Activity/ }));
    expect(await screen.findByText("running")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Show arguments"));

    fireEvent.click(lastFormButton());
    expect(await screen.findByText("[Generation stopped]")).toBeInTheDocument();
    await waitFor(() => expect(sent("post", `${RUN9}/cancel`)).toHaveLength(1));
  });

  it("asks for approval mid-run and forwards the decision", async () => {
    net.routes.push(on("post", `${RUN9}/approve`, { status: 200 }));
    streams.push(
      streamOf(
        [
          frame("run.status", { status: "running" }),
          frame("tool.approval_required", {
            approval_request_id: "ap1",
            tool_name: "http_request",
            tool_args: { url: "https://x" },
          }),
        ],
        { open: true },
      ),
    );
    renderApp("/assignments/a1");
    await screen.findByText("Find flights");
    send("Call it");
    expect(await screen.findByText("Approval Required")).toBeInTheDocument();
    expect(screen.getByText("Awaiting Approval")).toBeInTheDocument();
    expect(chatBox()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(screen.queryByText("Approval Required")).toBeNull(),
    );
    expect(body(sent("post", `${RUN9}/approve`)[0])).toEqual({
      approval_request_id: "ap1",
      approved: true,
    });
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Activity/ }));
    expect(
      await screen.findByText("Approval requested: http_request"),
    ).toBeInTheDocument();
  });

  it("reports a failed run", async () => {
    streams.push(streamOf([frame("run.failed", { error: "model died" })]));
    renderApp("/assignments/a1");
    await screen.findByText("Find flights");
    send("Go");
    expect(
      await screen.findByText("Sorry, an error occurred: model died"),
    ).toBeInTheDocument();
    expect(screen.getByText("Run failed")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Activity/ }));
    expect(await screen.findByText("Error: model died")).toBeInTheDocument();
  });

  it("resubmits a user message: drops the old answer and reruns", async () => {
    streams.push(streamOf([frame("run.completed", {})]));
    renderApp("/assignments/a1");
    await screen.findByText("Find flights");
    fireEvent.click(screen.getByRole("button", { name: "Resubmit message" }));
    await waitFor(() => expect(streamCalls()).toHaveLength(1));
    expect(sent("delete", `${A}/a1/messages/m2`)).toHaveLength(1);
    expect(body(sent("post", `${A}/a1/messages`)[0]).content).toBe(
      "Find flights",
    );
    await waitFor(() =>
      expect(screen.queryByText("Here are flights")).toBeNull(),
    );
  });

  it("reports failed sends and retries", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    net.routes.unshift(
      on("post", `${A}/a1/messages`, { status: 500 }),
      on("delete", `${A}/a1/messages/m2`, { status: 500 }),
    );
    renderApp("/assignments/a1");
    await screen.findByText("Find flights");
    send("Go");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(
      await screen.findByText("Failed to send message"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getAllByRole("button", { name: "Resubmit message" })[0],
    );
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(
      await screen.findByText("Failed to retry message"),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(/Sorry, I encountered an error/).length,
    ).toBeGreaterThan(0);
  });

  it("sends the prompt handed over by the home page", async () => {
    renderApp("/assignments/new1", { initialMessage: "Hello agent" });
    await waitFor(() =>
      expect(sent("post", `${A}/new1/messages`)).toHaveLength(1),
    );
    expect(body(sent("post", `${A}/new1/messages`)[0]).content).toBe(
      "Hello agent",
    );
  });

  it("sends the handed-over prompt only once the run history has loaded", async () => {
    const runs = held("get", `${A}/new1/runs`);
    net.routes.unshift(
      runs.route,
      on("post", `${A}/new1/messages`, {
        status: 201,
        data: {
          assignment_id: "new1",
          user_message: { id: "m1" },
          run: { id: "r1", status: "queued", stream_url: "/stream" },
        },
      }),
    );
    streams.push(
      streamOf(
        [
          frame("run.status", { status: "running" }),
          frame("step.reasoning", { step_index: 1, content: "live thought" }),
        ],
        { open: true },
      ),
    );
    renderApp("/assignments/new1", { initialMessage: "Hello agent" });
    await waitFor(() => expect(sent("get", `${A}/new1/runs`)).toHaveLength(1));
    // Still loading: sending now would race the load and lose the run's state.
    expect(sent("post", `${A}/new1/messages`)).toHaveLength(0);

    await act(async () => runs.release({ data: { data: [] } }));
    expect(await screen.findByText("live thought")).toBeInTheDocument();
    expect(screen.getByText("Hello agent")).toBeInTheDocument();
    expect(sent("post", `${A}/new1/messages`)).toHaveLength(1);
  });

  it("drops a load overtaken by a switch to another assignment", async () => {
    const a1Messages = held("get", `${A}/a1/messages`);
    net.routes.unshift(
      a1Messages.route,
      on("get", `${A}/a2/runs`, { data: { data: [] } }),
    );
    let go!: (path: string) => void;
    const Nav = () => {
      go = useNavigate();
      return null;
    };
    render(
      providers(
        <MemoryRouter initialEntries={["/assignments/a1"]}>
          <Nav />
          <Routes>
            <Route
              path="/assignments/:assignmentId"
              element={<AssignmentPage />}
            />
          </Routes>
        </MemoryRouter>,
      ),
    );
    await waitFor(() =>
      expect(sent("get", `${A}/a1/messages`)).toHaveLength(1),
    );
    act(() => go("/assignments/a2"));
    expect(
      await screen.findByText("Start the conversation..."),
    ).toBeInTheDocument();

    await act(async () =>
      a1Messages.release({
        data: { data: MESSAGES, pagination: { has_more: false } },
      }),
    );
    expect(
      screen.getByRole("heading", { name: "Untitled Assignment" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Find flights")).toBeNull();
    expect(sent("get", `${A}/a1/runs`)).toHaveLength(0);
  });

  it("handles a run that does not stream", async () => {
    net.routes.unshift(
      on("post", `${A}/a1/messages`, {
        data: { assignment_id: "a1", user_message: {}, run: null },
      }),
    );
    renderApp("/assignments/a1");
    await screen.findByText("Find flights");
    send("Go");
    await waitFor(() =>
      expect(sent("post", `${A}/a1/messages`)).toHaveLength(1),
    );
    await waitFor(() => expect(chatBox()).not.toBeDisabled());
    fireEvent.click(
      screen.getAllByRole("button", { name: "Resubmit message" })[0],
    );
    await waitFor(() =>
      expect(sent("post", `${A}/a1/messages`)).toHaveLength(2),
    );
    expect(streamCalls()).toHaveLength(0);
  });

  it("titles an untitled assignment, tolerating a missing run history", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp("/assignments/a2");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(
      await screen.findByRole("heading", { name: "Untitled Assignment" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Start the conversation...")).toBeInTheDocument();
  });

  it("shows an error page when the assignment cannot be loaded", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    net.routes.unshift(on("get", `${A}/a1`, { status: 404 }));
    renderApp("/assignments/a1");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    fireEvent.click(await screen.findByRole("button", { name: "Go Back" }));
    expect(
      await screen.findByPlaceholderText("Describe your work assignment..."),
    ).toBeInTheDocument();
  });

  it("tolerates a run detail that fails to load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    net.routes.unshift(on("get", `${A}/a1/runs/r2`, { status: 500 }));
    renderApp("/assignments/a1");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(await screen.findByText("Find flights")).toBeInTheDocument();
    expect(await screen.findByText("Completed")).toBeInTheDocument();
  });
});

describe("Index", () => {
  beforeEach(standardRoutes);

  const rowMenu = (title: string) => {
    let el: HTMLElement | null = screen.getByText(title);
    while (el && !el.querySelector('[aria-haspopup="menu"]'))
      el = el.parentElement;
    return el!.querySelector('[aria-haspopup="menu"]') as HTMLElement;
  };
  const hero = () =>
    screen.getByPlaceholderText("Describe your work assignment...");

  it("lists assignments, filters them, and pages in more", async () => {
    renderApp("/");
    expect(await screen.findByText("Plan trip")).toBeInTheDocument();
    expect(screen.getByText("Trip to Rome")).toBeInTheDocument();
    expect(screen.getByText("Work assignment")).toBeInTheDocument();
    expect(screen.getByText("Just now")).toBeInTheDocument();
    expect(screen.getByText("5h ago")).toBeInTheDocument();

    const search = screen.getByPlaceholderText("Search assignments...");
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No matching assignments.")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "bud" } });
    expect(screen.queryByText("Plan trip")).toBeNull();
    fireEvent.change(search, { target: { value: "" } });

    const viewport = document.querySelector(
      "[data-radix-scroll-area-viewport]",
    ) as HTMLElement;
    fireEvent.scroll(viewport);
    expect(await screen.findByText("Old work")).toBeInTheDocument();
    expect(screen.getByText("3d ago")).toBeInTheDocument();
    fireEvent.scroll(viewport);
    expect(net.sent.filter((c) => c.params?.page === 2)).toHaveLength(1);
  });

  it("starts an assignment from a suggested prompt", async () => {
    renderApp("/");
    await screen.findByText("Plan trip");
    fireEvent.click(screen.getByRole("button", { name: "New Assignment" }));
    expect(document.activeElement).toBe(hero());
    fireEvent.click(
      screen.getByRole("button", { name: "Help me plan a project timeline" }),
    );
    expect(hero()).toHaveValue("Help me plan a project timeline");
    fireEvent.keyDown(hero(), { key: "Enter", shiftKey: true });
    expect(sent("post", A)).toHaveLength(0);
    fireEvent.keyDown(hero(), { key: "Enter" });
    await waitFor(() => expect(sent("post", A)).toHaveLength(1));
    expect(body(sent("post", A)[0])).toEqual({
      title: "Help me plan a project timeline",
      metadata: { context: "Help me plan a project timeline" },
    });
    // The assignment page picks up the prompt as its first message.
    await waitFor(() =>
      expect(sent("post", `${A}/new1/messages`)).toHaveLength(1),
    );
  });

  it("truncates a long prompt into the title, and ignores a blank one", async () => {
    renderApp("/");
    await screen.findByText("Plan trip");
    fireEvent.keyDown(hero(), { key: "Enter" });
    fireEvent.change(hero(), { target: { value: "y".repeat(70) } });
    const sendButton = hero().parentElement!.querySelector("button")!;
    fireEvent.click(sendButton);
    await waitFor(() => expect(sent("post", A)).toHaveLength(1));
    expect(body(sent("post", A)[0]).title).toBe(`${"y".repeat(50)}...`);
  });

  it("renames an assignment inline", async () => {
    net.routes.push(on("patch", `${A}/a1`, { data: ASSIGNMENT("a1", "x") }));
    renderApp("/");
    await screen.findByText("Plan trip");
    fireEvent.keyDown(rowMenu("Plan trip"), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByDisplayValue("Plan trip");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByDisplayValue("Plan trip")).toBeNull();

    fireEvent.keyDown(rowMenu("Plan trip"), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const editor = await screen.findByDisplayValue("Plan trip");
    fireEvent.click(editor);
    fireEvent.change(editor, { target: { value: " " } });
    const before = sent("patch", `${A}/a1`).length;
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(sent("patch", `${A}/a1`)).toHaveLength(before);
    fireEvent.change(editor, { target: { value: " Rome trip " } });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(await screen.findByText("Rome trip")).toBeInTheDocument();
    expect(body(sent("patch", `${A}/a1`).at(-1))).toEqual({
      title: "Rome trip",
    });
  });

  it("keeps the rename field focused, and saves nothing unchanged", async () => {
    renderApp("/");
    await screen.findByText("Plan trip");
    fireEvent.keyDown(rowMenu("Plan trip"), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const editor = await screen.findByDisplayValue("Plan trip");
    // The closing menu must not take focus back: that blur would save at once.
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(editor).toHaveFocus();

    fireEvent.blur(editor);
    await waitFor(() =>
      expect(screen.queryByDisplayValue("Plan trip")).toBeNull(),
    );
    expect(sent("patch", `${A}/a1`)).toHaveLength(0);
  });

  it("deletes an assignment after confirmation", async () => {
    net.routes.push(on("delete", `${A}/a1`, { status: 204 }));
    renderApp("/");
    await screen.findByText("Plan trip");
    fireEvent.keyDown(rowMenu("Plan trip"), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    let dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent("delete", `${A}/a1`)).toHaveLength(0);

    fireEvent.keyDown(rowMenu("Plan trip"), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.queryByText("Plan trip")).toBeNull());
  });

  it("opens an assignment from the list", async () => {
    renderApp("/");
    fireEvent.click(await screen.findByText("Budget"));
    expect(
      await screen.findByRole("heading", { name: "Untitled Assignment" }),
    ).toBeInTheDocument();
  });

  it("reports failures to load, create, rename and delete", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    net.routes.unshift(
      on("post", A, { status: 500 }),
      on("patch", `${A}/a1`, { status: 500 }),
      on("delete", `${A}/a1`, { status: 500 }),
    );
    renderApp("/");
    await screen.findByText("Plan trip");

    fireEvent.change(hero(), { target: { value: "x" } });
    fireEvent.keyDown(hero(), { key: "Enter" });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(
      await screen.findByText("Failed to create assignment"),
    ).toBeInTheDocument();

    fireEvent.keyDown(rowMenu("Plan trip"), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const editor = await screen.findByDisplayValue("Plan trip");
    fireEvent.change(editor, { target: { value: "New" } });
    fireEvent.blur(editor);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(
      await screen.findByText("Failed to rename assignment"),
    ).toBeInTheDocument();
    fireEvent.keyDown(screen.getByDisplayValue("New"), { key: "Escape" });

    fireEvent.keyDown(rowMenu("Plan trip"), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(
      await screen.findByText("Failed to delete assignment"),
    ).toBeInTheDocument();
  });

  it("shows the empty state when the list fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    net.routes.unshift(on("get", A, { status: 500 }));
    renderApp("/");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(
      await screen.findByText("Failed to load assignments"),
    ).toBeInTheDocument();
    expect(screen.getByText(/No work assignments yet/)).toBeInTheDocument();
  });

  it("opens settings and account, and logs out", async () => {
    renderApp("/");
    await screen.findByText("Plan trip");
    const userButton = () =>
      screen.getByText("ada@bouc.test").closest("button")!;
    for (const item of ["Settings", "Account"]) {
      fireEvent.keyDown(userButton(), { key: "Enter" });
      fireEvent.click(screen.getByRole("menuitem", { name: item }));
      fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull(),
      );
    }
    fireEvent.keyDown(userButton(), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));
    expect(logoutUser).toHaveBeenCalled();
  });
});

describe("App", () => {
  it("signs in with the stub and shows the assignments home", async () => {
    vi.stubEnv("VITE_IDENTITY_PROVIDER", "stub");
    standardRoutes();
    window.history.pushState({}, "", "/");
    render(<App />);
    expect(
      await screen.findByPlaceholderText("Describe your work assignment..."),
    ).toBeInTheDocument();
  });
});
