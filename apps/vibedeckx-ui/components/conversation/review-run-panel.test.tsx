// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runFixture = {
  id: "r1", project_id: "p1", branch: "dev",
  source_session_id: "s-src", source_turn_end_index: 4,
  reviewer_session_id: "s-rev", review_focus: null, review_target: null,
  review_span: "this_turn", feedback_snapshot: "old feedback",
  status: "discussing", error: null, created_at: "", updated_at: "",
};

vi.mock("@/lib/api", () => ({
  api: {
    getActiveWorkflowRuns: vi.fn(async () => ({ runs: [runFixture] })),
    workflowRunGate: vi.fn(async () => runFixture),
    cancelWorkflowRun: vi.fn(async () => runFixture),
    scheduleResume: vi.fn(async () => runFixture),
    dismissWorkflowRun: vi.fn(async () => runFixture),
  },
  // Pure helper — the real one, so the loop card reads params as it does in the app.
  repeatLoopParams: (run: { params?: string | null }) => {
    try { return run.params ? JSON.parse(run.params) : null; } catch { return null; }
  },
  reviewRunParams: (run: { params?: string | null }) => {
    try { return run.params ? JSON.parse(run.params) : {}; } catch { return {}; }
  },
}));
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children?: unknown }) => <div>{String(children ?? "")}</div>,
}));

import { formatResumeAt, ReviewRunPanel } from "./review-run-panel";
import { NotificationInboxProvider } from "@/hooks/notification-inbox-context";
import { api } from "@/lib/api";
import { resetWorkflowRunsInflightForTests } from "@/lib/workflow-runs-fetch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ReviewRunPanel discussing state", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it("shows the discussing hint and a Finalize button", async () => {
    expect(container.textContent).toContain("Discussing");
    const btn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Finalize review"]',
    );
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toBe("Finalize");
    // 讨论态不显示发送/编辑(那是 waiting_feedback 的控件)。
    expect(container.textContent).not.toContain("Send feedback");
  });

  it("clicking finalize calls the gate with the finalize action", async () => {
    const btn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Finalize review"]',
    )!;
    await act(async () => { btn.click(); });
    expect(api.workflowRunGate).toHaveBeenCalledWith("r1", "finalize");
  });
});

describe("ReviewRunPanel review loop", () => {
  let container: HTMLDivElement;
  let root: Root;
  type Fixture = Omit<typeof runFixture, "error" | "status" | "reviewer_session_id"> & {
    error: string | null; status: string; reviewer_session_id: string | null;
    loop_id?: string | null; round?: number; max_rounds?: number | null; verdict?: string | null;
  };

  async function renderWith(run: Fixture) {
    resetWorkflowRunsInflightForTests();
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValueOnce({ runs: [run] } as never);
    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
  }
  const buttonNamed = (text: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === text);

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
    // Tests here swap the list mock's implementation; put the suite default back.
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [runFixture] } as never);
  });

  it("ship: accepting is the primary action and sends nothing; sending the notes stays possible", async () => {
    await renderWith({ ...runFixture, status: "waiting_feedback", verdict: "ship", loop_id: "r1", round: 2, max_rounds: 3 });
    expect(container.textContent).toContain("ship");
    expect(container.textContent).toContain("Round 2 / 3");
    expect(buttonNamed("Send feedback")).toBeDefined();
    await act(async () => { buttonNamed("Accept")!.click(); });
    expect(api.workflowRunGate).toHaveBeenCalledWith("r1", "accept");
  });

  it("needs-changes keeps today's gate, with the verdict shown; a single-pass run shows no round", async () => {
    await renderWith({ ...runFixture, status: "waiting_feedback", verdict: "needs-changes" });
    expect(container.textContent).toContain("needs-changes");
    expect(container.textContent).not.toContain("Round");
    expect(buttonNamed("Accept")).toBeUndefined();
    expect(buttonNamed("Send feedback")).toBeDefined();
  });

  it("an unrecognised verdict is labelled as the user's call — and a pre-loop worker's run renders the same", async () => {
    await renderWith({ ...runFixture, status: "waiting_feedback", verdict: null });
    expect(container.textContent).toContain("Not detected");
    act(() => root.unmount());
    root = createRoot(container);
    await renderWith({ ...runFixture, status: "waiting_feedback" }); // no verdict field at all
    expect(container.textContent).toContain("Not detected");
    expect(buttonNamed("Send feedback")).toBeDefined();
  });

  it("the re-review gate confirms the next round or ends the loop", async () => {
    const gate = { ...runFixture, status: "waiting_rereview", reviewer_session_id: null, loop_id: "r0", round: 2, max_rounds: 3 };
    await renderWith(gate);
    // Every action re-reads the list; keep serving the gate so both buttons can be exercised.
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [gate] } as never);
    expect(container.textContent).toContain("Changes made — waiting for you");
    await act(async () => { buttonNamed("Re-review")!.click(); });
    expect(api.workflowRunGate).toHaveBeenCalledWith("r1", "rereview", undefined, { extend: false });
    await act(async () => { buttonNamed("End loop")!.click(); });
    expect(api.cancelWorkflowRun).toHaveBeenCalledWith("r1");
  });

  it("past the cap the gate asks for one more round explicitly", async () => {
    await renderWith({ ...runFixture, status: "waiting_rereview", reviewer_session_id: null, loop_id: "r0", round: 4, max_rounds: 3 });
    expect(container.textContent).toContain("3-round limit");
    expect(buttonNamed("Re-review")).toBeUndefined();
    await act(async () => { buttonNamed("Add round")!.click(); });
    expect(api.workflowRunGate).toHaveBeenCalledWith("r1", "rereview", undefined, { extend: true });
  });

  describe("while the source applies the feedback", () => {
    const fixing = {
      ...runFixture, status: "completed", verdict: "needs-changes", loop_id: "r1", round: 1, max_rounds: 3,
      current_step: { kind: "feedback", role: "source", session_id: "s-src" },
    };
    async function renderFixing(run: Fixture & { params?: string | null; loop_manual?: number }) {
      resetWorkflowRunsInflightForTests();
      vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [], addressingFeedback: [run] } as never);
      await act(async () => {
        root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
      });
    }

    it("the loop's card stays up with the round, and says what happens after the fix", async () => {
      await renderFixing(fixing);
      expect(container.textContent).toContain("Source session is applying the feedback");
      expect(container.textContent).toContain("Round 1 / 3");
      expect(container.textContent).toContain("The reviewer will re-review once the fix is done.");
      expect(buttonNamed("Send feedback")).toBeUndefined();
    });

    it("a listed run with no open feedback step is not shown as fixing", async () => {
      await renderFixing({ ...fixing, current_step: null } as never);
      expect(container.textContent).not.toContain("applying the feedback");
      expect(buttonNamed("End loop")).toBeUndefined();
    });

    it("an active run mid-delivery still reads as sending, not applying", async () => {
      resetWorkflowRunsInflightForTests();
      vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [{ ...fixing, status: "sending_feedback" }] } as never);
      await act(async () => {
        root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
      });
      expect(container.textContent).toContain("Sending feedback");
      expect(container.textContent).not.toContain("applying the feedback");
    });

    it("delivery outcome unknown keeps its gate: resend or End, not 'applying'", async () => {
      resetWorkflowRunsInflightForTests();
      vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({
        runs: [{ ...fixing, status: "waiting_feedback", loop_id: null, error: "发送状态未知" }],
      } as never);
      await act(async () => {
        root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
      });
      expect(container.textContent).not.toContain("applying the feedback");
      expect(buttonNamed("Send feedback")).toBeDefined();
      expect(buttonNamed("End")).toBeDefined();
    });

    it("End loop lets the fix finish and stops the loop", async () => {
      await renderFixing(fixing);
      await act(async () => { buttonNamed("End loop")!.click(); });
      expect(api.cancelWorkflowRun).toHaveBeenCalledWith("r1");
    });

    it("once ended, the card says so and offers no End", async () => {
      await renderFixing({ ...fixing, params: JSON.stringify({ stopAfterCurrent: true }) });
      expect(container.textContent).toContain("loop ends after this");
      expect(buttonNamed("End loop")).toBeUndefined();
    });

    it("a manual loop, the last round, or a single review: no promise of an automatic re-review", async () => {
      await renderFixing({ ...fixing, loop_manual: 1 });
      expect(container.textContent).toContain("next round will wait for you");
      act(() => root.unmount());
      root = createRoot(container);
      await renderFixing({ ...fixing, round: 3 });
      expect(container.textContent).toContain("The next round will wait for you once the fix is done.");
      act(() => root.unmount());
      root = createRoot(container);
      await renderFixing({ ...fixing, loop_id: null, round: undefined, max_rounds: undefined });
      expect(container.textContent).toContain("Source session is applying the feedback");
      expect(container.textContent).not.toContain("Round");
      expect(container.textContent).not.toContain("re-review");
      expect(buttonNamed("End")).toBeUndefined();
      expect(buttonNamed("End loop")).toBeUndefined();
    });
  });

  it("a re-review that could not be sent stays on the gate and shows the worker's reason", async () => {
    const gate = { ...runFixture, status: "waiting_rereview", reviewer_session_id: null, loop_id: "r0", round: 2, max_rounds: 3 };
    await renderWith(gate);
    vi.mocked(api.workflowRunGate).mockRejectedValueOnce(new Error("reviewer 正在回复中，复审未发出。请等待其完成后重试。"));
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [gate] } as never);
    await act(async () => { buttonNamed("Re-review")!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(container.textContent).toContain("复审未发出");
    expect(buttonNamed("Re-review")).toBeDefined();
  });
});

describe("ReviewRunPanel WS reconnect reconciliation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetWorkflowRunsInflightForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  // 掉线期间发出的 WorkflowRunUpdated 是丢帧且不重放的,面板手里 0 条 run 时
  // 又不会轮询 —— 没有这次对账,重连后面板会一直空着(2026-08-18 事故)。
  it("re-reads on a streamEpoch bump and surfaces a run pushed while the socket was down", async () => {
    const waiting = { ...runFixture, status: "waiting_feedback" as const, feedback_snapshot: "verdict" };
    vi.mocked(api.getActiveWorkflowRuns)
      .mockResolvedValueOnce({ runs: [] })
      .mockResolvedValueOnce({ runs: [waiting] });

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    expect(container.textContent).toBe("");

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={1} />);
    });
    expect(api.getActiveWorkflowRuns).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Feedback ready — waiting for you");
  });

  it("does not re-read when nothing but an unrelated re-render happens", async () => {
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [] });

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    expect(api.getActiveWorkflowRuns).toHaveBeenCalledTimes(1);
  });
});

describe("ReviewRunPanel out-of-order reads", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetWorkflowRunsInflightForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  // mount 的那次读发出得早、返回得晚(远程代理往返会互相超车)。它带的是 run 出现
  // 之前的空快照,若允许落地就会把重连对账刚拉到的 run 再抹掉。
  it("keeps the newest read when an earlier one resolves last", async () => {
    const waiting = { ...runFixture, status: "waiting_feedback" as const };
    let resolveMount: (payload: { runs: typeof waiting[] }) => void = () => {};
    vi.mocked(api.getActiveWorkflowRuns)
      .mockReturnValueOnce(new Promise((resolve) => { resolveMount = resolve; }))
      .mockResolvedValueOnce({ runs: [waiting] });

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    // 重连对账:第二次读先返回,面板显示 run。
    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={1} />);
    });
    expect(container.textContent).toContain("Feedback ready — waiting for you");

    // mount 那次姗姗来迟的空快照必须被丢弃。
    await act(async () => { resolveMount({ runs: [] }); });
    expect(container.textContent).toContain("Feedback ready — waiting for you");
  });
});

// 休眠唤醒后 WS 是僵尸、轮询失败被静默吞掉,面板会短暂停留在睡前快照 —— 按钮
// 照常可点(这是有意的),于是点击撞上服务端的状态守卫。这一组锁住那次失败之后
// 的行为:提示按刷新后的真实状态写,只挂在自己的 run 上,并在状态再变时消失。
describe("ReviewRunPanel clears the run's bell entry", () => {
  let container: HTMLDivElement;
  let root: Root;
  let markReviewRunRead: ReturnType<typeof vi.fn<(runId: string, opts?: { runEnded?: boolean }) => void>>;

  const waiting = { ...runFixture, status: "waiting_feedback" as const, feedback_snapshot: "verdict" };
  const clickText = async (text: string) => {
    const btn = Array.from(container.querySelectorAll("button"))
      .find((b) => b.textContent?.includes(text))!;
    await act(async () => { btn.click(); });
    await act(async () => {});
  };

  const mount = async () => {
    await act(async () => {
      root.render(
        <NotificationInboxProvider value={{ markReviewRunRead }}>
          <ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />
        </NotificationInboxProvider>,
      );
    });
  };

  beforeEach(() => {
    resetWorkflowRunsInflightForTests();
    markReviewRunRead = vi.fn();
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [waiting] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  // 发反馈 = 已经读过这条 review,不该再要求用户点进 reviewer session 消红点。
  it("marks the run read after the feedback is sent back to the source session", async () => {
    await mount();
    await clickText("Send feedback");
    expect(api.workflowRunGate).toHaveBeenCalledWith("r1", "approve", undefined);
    // approve 之后 run → completed,所以连迟到的通知也一并交给 hook 收掉。
    expect(markReviewRunRead).toHaveBeenCalledWith("r1", { runEnded: true });
  });

  // 结论是 ship 时用户直接关掉卡片,同样算看过了。
  it("marks the run read after ending the run from the panel", async () => {
    await mount();
    await clickText("End");
    expect(api.cancelWorkflowRun).toHaveBeenCalledWith("r1");
    expect(markReviewRunRead).toHaveBeenCalledWith("r1", { runEnded: true });
  });

  // finalize 让 run 继续跑,下一轮的未读必须照常亮起来。
  it("does not mark the run ended when only finalizing the current round", async () => {
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [{ ...runFixture, status: "discussing" as const }] });
    await mount();
    const btn = container.querySelector<HTMLButtonElement>('button[aria-label="Finalize review"]')!;
    await act(async () => { btn.click(); });
    await act(async () => {});
    expect(markReviewRunRead).toHaveBeenCalledWith("r1", { runEnded: false });
  });

  // 动作没生效时 run 还等着用户,未读也就还该留着。
  it("leaves the bell alone when the gate action fails", async () => {
    vi.mocked(api.workflowRunGate).mockRejectedValue(new Error("run 不在等待反馈确认的状态"));
    await mount();
    await clickText("Send feedback");
    expect(markReviewRunRead).not.toHaveBeenCalled();
  });
});

describe("ReviewRunPanel stale-click errors", () => {
  let container: HTMLDivElement;
  let root: Root;

  const waiting = { ...runFixture, status: "waiting_feedback" as const, feedback_snapshot: "verdict" };
  const discussing = { ...runFixture, status: "discussing" as const };
  const clickApprove = async () => {
    const btn = Array.from(container.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Send feedback"))!;
    await act(async () => { btn.click(); });
    await act(async () => {});
  };

  beforeEach(() => {
    resetWorkflowRunsInflightForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it("explains a rejected approve with the refreshed status instead of the backend guard text", async () => {
    vi.mocked(api.getActiveWorkflowRuns)
      .mockResolvedValueOnce({ runs: [waiting] })   // 睡前快照:还挂着发送按钮
      .mockResolvedValue({ runs: [discussing] });   // 点击后对账:早就进讨论了
    vi.mocked(api.workflowRunGate).mockRejectedValue(new Error("run 不在等待反馈确认的状态"));

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    await clickApprove();

    expect(container.textContent).toContain("click Finalize");
    expect(container.textContent).not.toContain("run 不在等待反馈确认的状态");
  });

  // 面板常驻挂载(没有活跃 run 时只是 return null),旧写法里这行红字会活到
  // 下一次 review,挂在一个跟它毫无关系的 run 卡片下面。
  it("drops the message once that run's status changes again", async () => {
    vi.mocked(api.getActiveWorkflowRuns)
      .mockResolvedValueOnce({ runs: [waiting] })
      .mockResolvedValueOnce({ runs: [discussing] })
      .mockResolvedValue({ runs: [waiting] });      // 讨论完出了终稿
    vi.mocked(api.workflowRunGate).mockRejectedValue(new Error("run 不在等待反馈确认的状态"));

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    await clickApprove();
    expect(container.textContent).toContain("click Finalize");

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={1} />);
    });
    expect(container.textContent).not.toContain("click Finalize");
    expect(container.textContent).toContain("Feedback ready — waiting for you");
  });

  // run 在点击落地前就没了(已结束/被取消/反馈其实已发出):提示没有卡片可挂,
  // 又不能让面板直接消失 —— 否则用户点完只看到卡片凭空不见,得不到任何交代。
  it("keeps a dismissible notice when the run is gone by the time the click lands", async () => {
    vi.mocked(api.getActiveWorkflowRuns)
      .mockResolvedValueOnce({ runs: [waiting] })
      .mockResolvedValue({ runs: [] });
    vi.mocked(api.workflowRunGate).mockRejectedValue(new Error("run 不在等待反馈确认的状态"));

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    await clickApprove();
    expect(container.textContent).toContain("This review has already ended");

    const dismiss = container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!;
    await act(async () => { dismiss.click(); });
    expect(container.textContent).toBe("");
  });

  // 自己那趟读被更晚发出的读超车:提示必须用已经落地的那份(= 屏幕上的)快照来
  // 解释,而不是把后端原文当成"最新状态"写回去。
  it("explains from the newest landed snapshot when its own read is overtaken", async () => {
    let resolveOwn: (payload: { runs: typeof waiting[] }) => void = () => {};
    vi.mocked(api.getActiveWorkflowRuns)
      .mockResolvedValueOnce({ runs: [waiting] })                                    // mount
      .mockReturnValueOnce(new Promise((resolve) => { resolveOwn = resolve; }))      // 点击后那趟(共享)
      .mockResolvedValueOnce({ runs: [discussing] });                                // epoch 对账,先落地
    vi.mocked(api.workflowRunGate).mockRejectedValue(new Error("run 不在等待反馈确认的状态"));

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    await clickApprove();

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={1} />);
    });
    // 迟到的那趟带着动作之前的快照返回。
    await act(async () => { resolveOwn({ runs: [waiting] }); });
    await act(async () => {});

    expect(container.textContent).toContain("click Finalize");
    expect(container.textContent).not.toContain("run 不在等待反馈确认的状态");
  });

  // 无主提示的 status 恒为 null,状态比较清不掉它;下一次 review 开起来时它必须
  // 自己让位,否则又变成"红字挂在一个不相干的 run 上"——这次要修的原病。
  it("drops the orphan notice as soon as a new review shows up", async () => {
    const nextRun = { ...runFixture, id: "r2", status: "discussing" as const };
    vi.mocked(api.getActiveWorkflowRuns)
      .mockResolvedValueOnce({ runs: [waiting] })
      .mockResolvedValueOnce({ runs: [] })
      .mockResolvedValue({ runs: [nextRun] });
    vi.mocked(api.workflowRunGate).mockRejectedValue(new Error("run 不在等待反馈确认的状态"));

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    await clickApprove();
    expect(container.textContent).toContain("This review has already ended");

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={1} />);
    });
    expect(container.textContent).not.toContain("This review has already ended");
    expect(container.textContent).toContain("Discussing");
  });

  // 按钮在 finally 里就放开了,用户可以在第一趟对账还没回来时重试。重试成功之后
  // 不能再冒出上一轮那条红字。
  it("lets a newer action invalidate the previous one's late explanation", async () => {
    let resolveFirst: (payload: { runs: typeof waiting[] }) => void = () => {};
    vi.mocked(api.getActiveWorkflowRuns)
      .mockResolvedValueOnce({ runs: [waiting] })                                    // mount
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))    // 第一次点击的对账
      .mockResolvedValue({ runs: [] });                                              // 重试成功后的对账
    vi.mocked(api.workflowRunGate)
      .mockRejectedValueOnce(new Error("run 不在等待反馈确认的状态"))
      .mockResolvedValueOnce(waiting); // 返回值组件不看,给个类型合法的 run 即可

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    await clickApprove();   // 失败,对账还挂着
    await clickApprove();   // 重试成功,面板刷成空
    expect(container.textContent).toBe("");

    await act(async () => { resolveFirst({ runs: [] }); });
    await act(async () => {});
    expect(container.textContent).toBe("");
  });

  // 唤醒后的恢复点:页面重新可见就对账,而不是干等下一次成功轮询。
  it("re-reads when the page becomes visible again", async () => {
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [] });

    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    expect(api.getActiveWorkflowRuns).toHaveBeenCalledTimes(1);

    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(api.getActiveWorkflowRuns).toHaveBeenCalledTimes(2);
  });
});

describe("ReviewRunPanel repeat loop", () => {
  let container: HTMLDivElement;
  let root: Root;
  const loopRun = (over: Record<string, unknown> = {}) => ({
    ...runFixture, id: "l2", kind: "repeat", reviewer_session_id: null, review_focus: null,
    status: "running_task", error: null, loop_id: "l1", round: 2, max_rounds: 20,
    params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, prevItem: "order 17", remaining: "4" }),
    ...over,
  });

  async function renderWith(run: ReturnType<typeof loopRun>) {
    resetWorkflowRunsInflightForTests();
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [run] } as never);
    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
  }
  const buttonNamed = (text: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === text);

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [runFixture] } as never);
  });

  it("a finished loop's card stays, names the last session, and closes only on ✕", async () => {
    const done = loopRun({ status: "completed", round: 5, awaiting_dismissal: 1 });
    resetWorkflowRunsInflightForTests();
    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [], awaitingDismissal: [done] } as never);
    await act(async () => {
      root.render(<ReviewRunPanel projectId="p1" branch="dev" runUpdate={null} streamEpoch={0} />);
    });
    expect(container.textContent).toContain("Done");
    expect(container.textContent).toContain("Last session: Orders #5");
    expect(buttonNamed("End")).toBeUndefined();
    expect(buttonNamed("Continue loop")).toBeUndefined();

    vi.mocked(api.getActiveWorkflowRuns).mockResolvedValue({ runs: [], awaitingDismissal: [] } as never);
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(); });
    expect(api.dismissWorkflowRun).toHaveBeenCalledWith("l2");
    await vi.waitFor(() => expect(container.textContent).toBe(""));
  });

  it("a gate for an iteration that could not start names THAT round, and no session that never existed", async () => {
    await renderWith(loopRun({
      status: "waiting_resume", round: 3, error: "Could not start the iteration session: resident_limit",
      params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, dispatchFailed: true }),
    }));
    expect(container.textContent).toContain("Iteration #3 could not start");
    expect(container.textContent).not.toContain("#2");
    expect(container.textContent).not.toContain("#3」");
  });

  it("shows the engine's ledger of completed items as a count that expands into the list", async () => {
    await renderWith(loopRun({
      params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, prevItem: "3", remaining: "5", doneItems: ["1", "2", "3"] }),
    }));
    expect(container.textContent).toContain("3 items done");
    expect(container.textContent).toContain("Last item3");
    expect(container.textContent).toContain("3 / 8");
    expect(container.textContent).not.toContain("left");
    expect(container.querySelector('[data-testid="loop-done-items"]')).toBeNull();
    await act(async () => { buttonNamed("3 items done")!.click(); });
    const list = container.querySelector('[data-testid="loop-done-items"]')!;
    expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["1", "2", "3"]);
  });

  it("a running iteration shows progress and offers the soft stop and the hard stop — never review controls", async () => {
    await renderWith(loopRun());
    expect(container.textContent).toContain("Orders");
    expect(container.textContent).toContain("Orders #2 is working");
    expect(container.textContent).not.toContain("limit");
    expect(container.textContent).toContain("Last itemorder 17");
    expect(container.textContent).toContain("4 left");
    expect(buttonNamed("Send feedback")).toBeUndefined();

    await act(async () => { buttonNamed("Stop after this item")!.click(); });
    expect(api.workflowRunGate).toHaveBeenCalledWith("l2", "pause");
    await act(async () => { buttonNamed("End")!.click(); });
    expect(api.cancelWorkflowRun).toHaveBeenCalledWith("l2");
  });

  describe("iteration cap — shown only once it is about to stop the loop, or did", () => {
    it("near the cap", async () => {
      await renderWith(loopRun({ round: 18 }));
      expect(container.textContent).toContain("2 iterations left before the limit");
    });
    it("on the last iteration", async () => {
      await renderWith(loopRun({ round: 20 }));
      expect(container.textContent).toContain("Last iteration (limit 20)");
    });
    it("a gate past the cap", async () => {
      await renderWith(loopRun({ status: "waiting_resume", round: 21 }));
      expect(container.textContent).toContain("Reached the 20-iteration limit");
    });
  });

  it("names where the instruction came from under the loop's name", async () => {
    await renderWith(loopRun({
      params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, preset: { kind: "plan", fields: { planFile: "PLAN.md" }, edited: true } }),
    }));
    expect(container.textContent).toContain("Plan: PLAN.md (edited)");
  });

  it("a loop without preset metadata (older worker) just has no source line", async () => {
    await renderWith(loopRun());
    expect(container.textContent).not.toContain("Plan:");
    expect(container.textContent).not.toContain("Custom");
  });

  it("once a pause is requested the soft-stop button is gone and the card says so", async () => {
    await renderWith(loopRun({
      params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, stopAfterCurrent: true }),
    }));
    expect(container.textContent).toContain("will pause after this item");
    expect(buttonNamed("Stop after this item")).toBeUndefined();
  });

  it("a resume gate shows why it stopped, names the iteration that stopped, and continues on click", async () => {
    await renderWith(loopRun({ id: "l3", status: "waiting_resume", round: 3, error: "This iteration reported blocked: it needs you before the loop can go on." }));
    expect(container.textContent).toContain("Paused — waiting for you");
    expect(container.textContent).toContain("reported blocked");
    // The gate row is round 3 — the iteration the user needs to look at is #2.
    expect(container.textContent).toContain("Orders #2");
    await act(async () => { buttonNamed("Continue loop")!.click(); });
    expect(api.workflowRunGate).toHaveBeenCalledWith("l3", "resume");
  });

  describe("handoff note", () => {
    const withNote = (over: Record<string, unknown> = {}) => loopRun({
      params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, handoff: true, handoffNote: "Known lessons:\n- run pnpm, not npm", ...over }),
    });

    it("is collapsed under Last handoff and expands on click", async () => {
      await renderWith(withNote());
      expect(container.textContent).toContain("Last handoff");
      expect(container.querySelector('[data-testid="loop-handoff-note"]')).toBeNull();
      await act(async () => { buttonNamed("Last handoff")!.click(); });
      expect(container.querySelector('[data-testid="loop-handoff-note"]')!.textContent).toBe("Known lessons:\n- run pnpm, not npm");
    });

    it("no note yet (first iteration, or handoff off) — no row", async () => {
      await renderWith(withNote({ handoffNote: null }));
      expect(container.textContent).not.toContain("Last handoff");
    });
  });

  describe("scheduled resume", () => {
    const NOW = new Date(2026, 10, 1, 9, 30).getTime();
    const HOUR = 60 * 60 * 1000;
    const gateRun = (over: Record<string, unknown> = {}) => loopRun({
      id: "l3", status: "waiting_resume", round: 3, error: "This iteration ended abnormally (failed): You've hit your limit · resets 2pm",
      params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, ...over }),
    });
    const setInput = async (el: HTMLInputElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const customInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Custom resume time"]')!;

    beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(NOW); });
    afterEach(() => { vi.mocked(Date.now).mockRestore(); });

    it("+1h / +5h schedule the gate that far from now", async () => {
      await renderWith(gateRun());
      await act(async () => { buttonNamed("Continue later")!.click(); });
      await act(async () => { buttonNamed("+1h")!.click(); });
      expect(api.scheduleResume).toHaveBeenCalledWith("l3", NOW + HOUR);
      await act(async () => { buttonNamed("Continue later")!.click(); });
      await act(async () => { buttonNamed("+5h")!.click(); });
      expect(api.scheduleResume).toHaveBeenLastCalledWith("l3", NOW + 5 * HOUR);
    });

    it("a custom time is sent as that local moment; a past one is refused before any request", async () => {
      await renderWith(gateRun());
      await act(async () => { buttonNamed("Continue later")!.click(); });
      await setInput(customInput(), "2026-11-01T08:00");
      await act(async () => { buttonNamed("Set this time")!.click(); });
      expect(container.textContent).toContain("That time has already passed");
      expect(api.scheduleResume).not.toHaveBeenCalled();

      await setInput(customInput(), "2026-11-01T14:05");
      await act(async () => { buttonNamed("Set this time")!.click(); });
      expect(api.scheduleResume).toHaveBeenCalledWith("l3", new Date(2026, 10, 1, 14, 5).getTime());
    });

    it("more than 7 days out is refused too", async () => {
      await renderWith(gateRun());
      await act(async () => { buttonNamed("Continue later")!.click(); });
      await setInput(customInput(), "2026-11-09T09:00");
      await act(async () => { buttonNamed("Set this time")!.click(); });
      expect(container.textContent).toContain("within 7 days");
      expect(api.scheduleResume).not.toHaveBeenCalled();
    });

    it("a scheduled gate says when, can be cancelled, and still resumes by hand", async () => {
      const at = new Date(2026, 10, 1, 14, 0).getTime();
      await renderWith(gateRun({ resumeAt: at }));
      expect(container.textContent).toContain("Continues automatically at 14:00");
      expect(buttonNamed("Continue later")).toBeUndefined();
      expect(buttonNamed("Continue loop")).toBeDefined();
      await act(async () => { buttonNamed("Cancel")!.click(); });
      expect(api.scheduleResume).toHaveBeenCalledWith("l3", null);
    });

    it("a refused schedule (old worker) shows the server's reason on the card", async () => {
      vi.mocked(api.scheduleResume).mockRejectedValueOnce(new Error("This machine's worker doesn't support scheduled resume yet — update the worker and try again."));
      await renderWith(gateRun());
      await act(async () => { buttonNamed("Continue later")!.click(); });
      await act(async () => { buttonNamed("+1h")!.click(); });
      expect(container.textContent).toContain("doesn't support scheduled resume yet");
    });

    it("only a gate offers it", async () => {
      await renderWith(loopRun({ params: JSON.stringify({ name: "Orders", prompt: "p", maxIterations: 20, maxMinutes: 240, resumeAt: NOW + HOUR }) }));
      expect(buttonNamed("Continue later")).toBeUndefined();
      expect(container.textContent).not.toContain("Continues automatically");
    });
  });

  it("formatResumeAt adds the date only when it is not today", () => {
    const now = new Date(2026, 10, 1, 9, 30).getTime();
    expect(formatResumeAt(new Date(2026, 10, 1, 14, 0).getTime(), now)).toBe("14:00");
    expect(formatResumeAt(new Date(2026, 10, 3, 7, 5).getTime(), now)).toBe("11/3 07:05");
  });
});
