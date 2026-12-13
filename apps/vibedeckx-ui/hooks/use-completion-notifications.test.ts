// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
}));
vi.mock('@/lib/api', () => api);

// The hook subscribes through this context in the real app; here we capture the
// listener so tests can push SSE frames synchronously.
const stream = vi.hoisted(() => ({ listener: null as ((data: unknown) => void) | null }));
vi.mock('@/hooks/global-event-stream', () => ({
  STREAM_RECONNECTED_EVENT: 'stream:reconnected',
  useGlobalEventStream: (listener: (data: unknown) => void) => {
    stream.listener = listener;
  },
}));

const played = vi.hoisted(() => ({ srcs: [] as string[] }));

import {
  CATCH_UP_RETRY_DELAYS_MS,
  CATCH_UP_SOUND_WINDOW_MS,
  LEGACY_STORAGE_KEY,
  SOUND_FOR_KIND,
  SOUND_URLS,
  groupNotifications,
  upsertNotification,
  useCompletionNotifications,
  type ServerNotification,
} from './use-completion-notifications';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (overrides: Partial<ServerNotification> = {}): ServerNotification => ({
  id: 'n1',
  kind: 'session_result_ready',
  project_id: 'p1',
  branch: 'dev',
  session_id: 's1',
  workflow_run_id: null,
  title: 'Session result is ready',
  body: 'Fix login',
  created_at: 10,
  read_at: null,
  ...overrides,
});

describe('SOUND_FOR_KIND', () => {
  it('gives success, review-ready, and failure three distinct cues', () => {
    expect(SOUND_FOR_KIND.session_result_ready).toBe(SOUND_URLS.completion);
    expect(SOUND_FOR_KIND.review_ready).toBe(SOUND_URLS.review);
    expect(SOUND_FOR_KIND.session_failed).toBe(SOUND_URLS.failure);
    // Both failure kinds share the failure cue — the distinction the user needs
    // is success vs. review vs. something-went-wrong.
    expect(SOUND_FOR_KIND.workflow_failed).toBe(SOUND_URLS.failure);
    expect(new Set(Object.values(SOUND_FOR_KIND)).size).toBe(3);
  });
});

describe('SOUND_URLS', () => {
  // The files are served with a one-day TTL and no content hash in the name, so
  // the ?v= query is the only thing that makes a replaced sound reach users.
  // Replacing a file without bumping its version would silently keep the old
  // cue in every cache — this catches that.
  it.each(Object.entries(SOUND_URLS))('%s carries the sha256 prefix of its file', (_name, url) => {
    const match = /^\/sounds\/([\w-]+\.mp3)\?v=([0-9a-f]{8})$/.exec(url);
    expect(match).not.toBeNull();
    const [, file, version] = match!;
    const bytes = readFileSync(join(__dirname, '..', 'public', 'sounds', file));
    expect(version).toBe(createHash('sha256').update(bytes).digest('hex').slice(0, 8));
  });
});

describe('upsertNotification', () => {
  it('inserts newest-first by created_at', () => {
    const older = row({ id: 'a', created_at: 1 });
    const newer = row({ id: 'b', created_at: 9 });
    expect(upsertNotification([older], newer).map((n) => n.id)).toEqual(['b', 'a']);
  });

  it('replaces by notification id rather than appending a duplicate', () => {
    const first = row({ id: 'a', read_at: null });
    const replayed = row({ id: 'a', read_at: 55 });
    const result = upsertNotification([first], replayed);
    expect(result).toHaveLength(1);
    expect(result[0].read_at).toBe(55);
  });

  it('keys on the full notification id, so two sessions on one branch stay separate', () => {
    const a = row({ id: 'session:sA:turn:2:result-ready', session_id: 'sA' });
    const b = row({ id: 'session:sB:turn:2:result-ready', session_id: 'sB' });
    expect(upsertNotification([a], b)).toHaveLength(2);
  });
});

describe('groupNotifications', () => {
  it('collapses repeated completions of one session into one group led by the newest', () => {
    let list: ServerNotification[] = [];
    for (const [id, at] of [['s1:t2', 2], ['s1:t5', 5], ['s1:t9', 9]] as const) {
      list = upsertNotification(list, row({ id, created_at: at }));
    }
    const groups = groupNotifications(list);
    expect(groups).toHaveLength(1);
    expect(groups[0].latest.id).toBe('s1:t9');
    expect(groups[0].count).toBe(3);
    expect(groups[0].unreadCount).toBe(3);
    expect(groups[0].ids).toEqual(['s1:t9', 's1:t5', 's1:t2']);
  });

  it('unreadCount excludes retained read history — it means "new since you last looked"', () => {
    // Two completions already seen (read, but still in the retained inbox) plus
    // one fresh one: the batch the user has yet to look at is 1, not 3.
    const list = [
      row({ id: 's1:t9', created_at: 9, read_at: null }),
      row({ id: 's1:t5', created_at: 5, read_at: 100 }),
      row({ id: 's1:t2', created_at: 2, read_at: 100 }),
    ];
    const [group] = groupNotifications(list);
    expect(group.count).toBe(3);
    expect(group.unreadCount).toBe(1);
    expect(group.unread).toBe(true);
  });

  it('a group is unread if ANY member is unread, even when the newest is read', () => {
    const list = [
      row({ id: 'new', created_at: 9, read_at: 100 }),
      row({ id: 'old', created_at: 2, read_at: null }),
    ];
    expect(groupNotifications(list)[0].unread).toBe(true);
    const allRead = list.map((n) => ({ ...n, read_at: 100 }));
    expect(groupNotifications(allRead)[0].unread).toBe(false);
  });

  it('keeps different sessions on one branch separate', () => {
    const list = [
      row({ id: 'a', session_id: 'sA', created_at: 9 }),
      row({ id: 'b', session_id: 'sB', created_at: 2 }),
    ];
    expect(groupNotifications(list)).toHaveLength(2);
  });

  it('keeps a failure separate from a success of the same session', () => {
    const list = [
      row({ id: 'ok', kind: 'session_result_ready', created_at: 9 }),
      row({ id: 'boom', kind: 'session_failed', created_at: 2 }),
    ];
    expect(groupNotifications(list)).toHaveLength(2);
  });

  it('never collapses workflow_failed milestones — distinct failures are distinct attention states', () => {
    const list = [
      row({ id: 'wf:r1:failed:v2', kind: 'workflow_failed', session_id: null, workflow_run_id: 'r1', created_at: 9 }),
      row({ id: 'wf:r1:failed:v1', kind: 'workflow_failed', session_id: null, workflow_run_id: 'r1', created_at: 2 }),
    ];
    expect(groupNotifications(list)).toHaveLength(2);
  });

  it('preserves newest-first ordering across groups', () => {
    const list = [
      row({ id: 'a2', session_id: 'sA', created_at: 9 }),
      row({ id: 'b1', session_id: 'sB', created_at: 5 }),
      row({ id: 'a1', session_id: 'sA', created_at: 2 }),
    ];
    expect(groupNotifications(list).map((g) => g.latest.id)).toEqual(['a2', 'b1']);
  });
});

/**
 * The hook can only be as correct as what it is handed. The original defect was
 * purely a wiring one — `urlSessionId` (an explicit `?session=` selection) was
 * passed as though it meant "visible" — so it lived entirely outside the hook's
 * own tests. These guard the composition instead.
 */
describe('page wiring: visibility source', () => {
  const read = async (rel: string) => {
    const fs = await import('node:fs');
    return fs.readFileSync(new URL(rel, import.meta.url), 'utf-8');
  };

  it('feeds the notification hook the rendered session, never the URL param', async () => {
    const page = await read('../app/page.tsx');
    expect(page).toMatch(/useCompletionNotifications\(activeNotificationSessionId, activeNotificationResultAt, activeNotificationTurnEndAt\)/);
    expect(page).toMatch(/onActiveSessionTurnEndAtChange=\{setRenderedTurnEndAt\}/);
    // Derived from what the conversation reports it is showing...
    expect(page).toMatch(/notificationViewActive = activeView === 'workspace' && agentTabActive && renderedResultAt !== null;/);
    expect(page).toMatch(/activeNotificationSessionId = notificationViewActive \? renderedSessionId : null;/);
    // ...and only while the Agent tab is on screen: the conversation stays
    // rendered behind Executors/Diff, where nobody is reading it.
    expect(page).toMatch(/onAgentTabActiveChange=\{setAgentTabActive\}/);
    // ...and only once the session stream has delivered a finished state: a
    // frozen or cached transcript is not the result.
    expect(page).toMatch(/onActiveSessionResultAtChange=\{setRenderedResultAt\}/);
    // ...and explicitly NOT from the URL selection.
    expect(page).not.toMatch(/activeNotificationSessionId\s*=[^;]*urlSessionId/);
  });

  it('subscribes to AgentConversation.onActiveSessionChange', async () => {
    const page = await read('../app/page.tsx');
    expect(page).toMatch(/onActiveSessionChange=\{setRenderedSessionId\}/);

    const conversation = await read('../components/agent/agent-conversation.tsx');
    // Reports the RESOLVED session (auto-restored included), not the prop.
    expect(conversation).toMatch(/const activeSessionId = session\?\.id \?\? null;/);
    expect(conversation).toMatch(/onActiveSessionChange\?\.\(activeSessionId\)/);
    // The result time comes from the session stream (see
    // use-agent-session.stream-finished.test.tsx), never from a restored status.
    expect(conversation).toMatch(/streamFinished\?\.sessionId === activeSessionId && status !== "running"/);
    expect(conversation).toMatch(/onActiveSessionResultAtChange\?\.\(activeSessionResultAt\)/);
  });
});

describe('useCompletionNotifications', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useCompletionNotifications>;

  // Published from an effect, not during render: assigning to an outer variable
  // mid-render is a side effect React (and eslint) rightly rejects. act() flushes
  // effects, so `latest` is current by the time assertions run.
  function Harness({ activeSessionId, activeResultAt, activeTurnEndAt }: {
    activeSessionId: string | null;
    activeResultAt: number | null;
    activeTurnEndAt: number | null;
  }) {
    const result = useCompletionNotifications(activeSessionId, activeResultAt, activeTurnEndAt);
    useEffect(() => {
      latest = result;
    });
    return null;
  }

  // createElement rather than JSX so this stays a .ts file alongside the hook.
  // By default a named session is showing a result the stream delivered just
  // now; pass `activeResultAt` to model a page that predates a milestone. The
  // newest turn_end on screen defaults to the same instant (clocks in sync);
  // pass `activeTurnEndAt` to pull the two apart.
  async function render(
    activeSessionId: string | null = null,
    activeResultAt: number | null = activeSessionId ? Date.now() : null,
    activeTurnEndAt: number | null = activeResultAt,
  ) {
    await act(async () => {
      root.render(createElement(Harness, { activeSessionId, activeResultAt, activeTurnEndAt }));
    });
  }

  const rerender = render;

  async function pushSse(notification: ServerNotification) {
    await act(async () => {
      stream.listener?.({ type: 'notification:created', projectId: notification.project_id, notification });
    });
  }

  async function reconnect() {
    await act(async () => {
      stream.listener?.({ type: 'stream:reconnected' });
    });
  }

  beforeEach(() => {
    played.srcs = [];
    api.getNotifications.mockResolvedValue([]);
    api.markNotificationRead.mockResolvedValue(undefined);
    api.markAllNotificationsRead.mockResolvedValue(undefined);
    window.localStorage.clear();
    // Audio is unimplemented in jsdom; record play() calls instead.
    vi.stubGlobal('Audio', class {
      currentTime = 0;
      preload = '';
      readyState = 4;
      constructor(public src: string) {}
      load() {}
      play() { played.srcs.push(this.src); return Promise.resolve(); }
    });
    // Reject the warm fetch so playSound takes its lazy fallback and constructs
    // Audio with the LOGICAL path — which is what these tests assert. (Warming
    // otherwise replaces the src with an opaque blob: URL.)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    stream.listener = null;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('hydrates from the server inbox on mount', async () => {
    api.getNotifications.mockResolvedValue([row({ id: 'a' }), row({ id: 'b', created_at: 20 })]);
    await render();
    expect(api.getNotifications).toHaveBeenCalled();
    expect(latest.notifications.map((n) => n.id)).toEqual(['b', 'a']);
  });

  it('drops the legacy branch-keyed localStorage entry after hydration, without uploading it', async () => {
    window.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify([{ id: 'p1:dev', read: false }]));
    await render();
    expect(window.localStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
    expect(latest.notifications).toEqual([]);
  });

  it('counts unread from the server read state, surviving a refresh', async () => {
    api.getNotifications.mockResolvedValue([row({ id: 'a', read_at: null }), row({ id: 'b', read_at: 5 })]);
    await render();
    expect(latest.unreadCount).toBe(1);
  });

  it('counts sessions needing attention, not individual turn milestones', async () => {
    // Three unread completions of one session + one of another: the badge should
    // say 2 (two sessions to look at), not 4.
    api.getNotifications.mockResolvedValue([
      row({ id: 's1:t9', session_id: 's1', created_at: 9 }),
      row({ id: 's1:t5', session_id: 's1', created_at: 5 }),
      row({ id: 's1:t2', session_id: 's1', created_at: 2 }),
      row({ id: 's2:t3', session_id: 's2', created_at: 3 }),
    ]);
    await render();
    expect(latest.unreadCount).toBe(2);
  });

  it('inserts a notification:created frame and plays its kind sound', async () => {
    await render();
    await pushSse(row({ id: 'a', kind: 'session_result_ready' }));
    expect(latest.notifications.map((n) => n.id)).toEqual(['a']);
    expect(played.srcs).toEqual([SOUND_URLS.completion]);
  });

  it.each([
    ['review_ready', SOUND_URLS.review],
    ['session_failed', SOUND_URLS.failure],
    ['workflow_failed', SOUND_URLS.failure],
  ] as const)('plays the %s cue', async (kind, src) => {
    await render();
    await pushSse(row({ id: `n-${kind}`, kind }));
    expect(played.srcs).toEqual([src]);
  });

  it('an SSE replay of an existing row neither duplicates nor re-plays the sound', async () => {
    await render();
    await pushSse(row({ id: 'a' }));
    await pushSse(row({ id: 'a' }));
    expect(latest.notifications).toHaveLength(1);
    expect(played.srcs).toHaveLength(1);
  });

  it('a row already present from hydration is not re-sounded by its SSE frame', async () => {
    api.getNotifications.mockResolvedValue([row({ id: 'a' })]);
    await render();
    await pushSse(row({ id: 'a' }));
    expect(played.srcs).toEqual([]);
  });

  it('auto-reads a notification targeting the exact active session', async () => {
    await render('s1');
    await pushSse(row({ id: 'a', session_id: 's1' }));
    expect(latest.notifications[0].read_at).not.toBeNull();
    expect(latest.unreadCount).toBe(0);
    expect(api.markNotificationRead).toHaveBeenCalledWith('a');
  });

  /**
   * A turn milestone's `created_at` is its turn_end's timestamp — another
   * machine's clock. It is judged against the turn_end on screen, never the
   * browser's clock, which may run behind the worker.
   */
  describe('clock skew between browser and worker', () => {
    it.each(['session_result_ready', 'session_failed'] as const)(
      'auto-reads a %s shown on screen even when the browser clock is behind',
      async (kind) => {
        // The browser stamped the result at 8; the worker ended the turn at 10.
        await render('s1', 8, 10);
        await pushSse(row({ id: 'a', kind, session_id: 's1', created_at: 10 }));
        expect(latest.unreadCount).toBe(0);
        expect(api.markNotificationRead).toHaveBeenCalledWith('a');
      },
    );

    it('the sweep reads a pending turn milestone on the turn_end, not the browser clock', async () => {
      api.getNotifications.mockResolvedValue([row({ id: 'a', session_id: 's1', created_at: 10 })]);
      await render(null);
      expect(latest.unreadCount).toBe(1);
      await rerender('s1', 8, 10);
      expect(latest.unreadCount).toBe(0);
      expect(api.markNotificationRead).toHaveBeenCalledWith('a');
    });

    it('leaves a turn milestone newer than the turn_end on screen unread, however far ahead the browser clock is', async () => {
      await render('s1', 1_000, 5);
      await pushSse(row({ id: 'a', session_id: 's1', created_at: 10 }));
      expect(latest.unreadCount).toBe(1);
      expect(api.markNotificationRead).not.toHaveBeenCalled();
    });

    it('leaves a turn milestone unread when no turn_end is on screen', async () => {
      await render('s1', 1_000, null);
      await pushSse(row({ id: 'a', session_id: 's1', created_at: 10 }));
      expect(latest.unreadCount).toBe(1);
      expect(api.markNotificationRead).not.toHaveBeenCalled();
    });

    // Workflow milestones are stamped by their own Date.now() AFTER the
    // session's last turn_end, which therefore can never cover them. Opening
    // the session later must still read them, on the browser-clock result.
    it.each([
      ['review_ready', { workflow_run_id: 'run-1' }],
      ['workflow_failed', { workflow_run_id: 'run-1' }],
      ['loop_done', { workflow_run_id: 'loop-1' }],
    ] as const)('still auto-reads a %s newer than the session\'s last turn_end', async (kind, extra) => {
      api.getNotifications.mockResolvedValue([
        row({ id: 'w', kind, session_id: 'rev', created_at: 20, ...extra }),
      ]);
      await render(null);
      expect(latest.unreadCount).toBe(1);
      // Opened later: the browser-clock result is recent, the last turn_end is
      // older than the milestone.
      await rerender('rev', Date.now(), 10);
      expect(latest.unreadCount).toBe(0);
      expect(api.markNotificationRead).toHaveBeenCalledWith('w');
    });

    it('catch-up stays silent for a turn milestone shown under a lagging browser clock', async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      try {
        const endedAt = Date.now() - 5_000;
        await render('s1', endedAt - 2_000, endedAt);
        api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: endedAt })]);
        await reconnect();
        expect(api.markNotificationRead).toHaveBeenCalledWith('x');
        expect(played.srcs).toEqual([]);
      } finally {
        delete (document as { visibilityState?: unknown }).visibilityState;
      }
    });
  });

  /**
   * Auto-read suppresses the *bell entry*, not the audible cue. The user is
   * looking at the page but not necessarily at the screen — the sound is how a
   * finished turn reaches them while they're elsewhere.
   */
  it('still plays the sound for the session on screen, even though it auto-reads', async () => {
    await render('s1');
    await pushSse(row({ id: 'a', session_id: 's1', kind: 'session_result_ready' }));
    expect(played.srcs).toEqual([SOUND_URLS.completion]);
    expect(latest.notifications[0].read_at).not.toBeNull();
    expect(latest.unreadCount).toBe(0);
  });

  it('leaves another session on the SAME BRANCH unread', async () => {
    await render('s1');
    // Same project + branch, different session — the exact bug the milestone
    // redesign exists to fix.
    await pushSse(row({ id: 'b', session_id: 's2', branch: 'dev', project_id: 'p1' }));
    expect(latest.notifications[0].read_at).toBeNull();
    expect(latest.unreadCount).toBe(1);
    expect(api.markNotificationRead).not.toHaveBeenCalled();
  });

  /**
   * Visibility must come from the session the conversation actually RENDERS.
   * Opening a workspace with no `?session=` still shows the branch's
   * auto-restored session; treating that as "nothing visible" would leave its
   * own results stuck unread while the user stares at them.
   */
  it('auto-reads an auto-restored session that was never named in the URL', async () => {
    // Mount with nothing selected (as a bare workspace URL would).
    await render(null);
    await pushSse(row({ id: 'a', session_id: 's-restored' }));
    expect(latest.notifications[0].read_at).toBeNull();

    // AgentConversation resolves and renders the branch's latest session and
    // reports it upward — no URL change involved.
    await rerender('s-restored');
    expect(latest.unreadCount).toBe(0);
    expect(api.markNotificationRead).toHaveBeenCalledWith('a');
  });

  it('stops auto-reading once the conversation reports nothing is rendered', async () => {
    await render('s1');
    // Leaving the workspace: the component unmounts and reports null.
    await rerender(null);
    await pushSse(row({ id: 'a', session_id: 's1' }));
    expect(latest.notifications[0].read_at).toBeNull();
    expect(latest.unreadCount).toBe(1);
  });

  it('navigating into a target session marks its pending notifications read', async () => {
    api.getNotifications.mockResolvedValue([row({ id: 'a', session_id: 's9', read_at: null })]);
    await render(null);
    expect(latest.unreadCount).toBe(1);

    await rerender('s9');
    expect(latest.unreadCount).toBe(0);
    expect(api.markNotificationRead).toHaveBeenCalledWith('a');
  });

  it('markRead updates the server and local state', async () => {
    api.getNotifications.mockResolvedValue([row({ id: 'a' })]);
    await render();
    await act(async () => { latest.markRead('a'); });
    expect(api.markNotificationRead).toHaveBeenCalledWith('a');
    expect(latest.notifications[0].read_at).not.toBeNull();
  });

  it('markAllRead updates the server and local state', async () => {
    api.getNotifications.mockResolvedValue([row({ id: 'a' }), row({ id: 'b', created_at: 2 })]);
    await render();
    await act(async () => { latest.markAllRead(); });
    expect(api.markAllNotificationsRead).toHaveBeenCalled();
    expect(latest.unreadCount).toBe(0);
  });

  it('a failed read mutation leaves the row unread so the next fetch reconciles it', async () => {
    api.getNotifications.mockResolvedValue([row({ id: 'a' })]);
    api.markNotificationRead.mockRejectedValue(new Error('offline'));
    await render();
    await act(async () => { latest.markRead('a'); });
    expect(latest.notifications[0].read_at).toBeNull();
    expect(latest.unreadCount).toBe(1);
  });

  it('markReviewRunRead clears every unread milestone of one run, across discussion rounds', async () => {
    // Two rounds of the same run: `review_ready` does not collapse in the bell,
    // so acting on the run has to sweep both, and nothing else.
    api.getNotifications.mockResolvedValue([
      row({ id: 'r1', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1', created_at: 1 }),
      row({ id: 'r2', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1', created_at: 2 }),
      row({ id: 'other', kind: 'review_ready', session_id: 'rev2', workflow_run_id: 'run-2', created_at: 3 }),
    ]);
    await render();
    expect(latest.unreadCount).toBe(3);

    await act(async () => { latest.markReviewRunRead('run-1'); });

    expect(api.markNotificationRead.mock.calls.map((c) => c[0]).sort()).toEqual(['r1', 'r2']);
    expect(latest.unreadCount).toBe(1);
    expect(latest.notifications.find((n) => n.id === 'other')?.read_at).toBeNull();
  });

  it('answers a review_ready that only arrives AFTER the run was consumed and ended', async () => {
    // 面板走 WS 直推、通知走 outbox drain,所以卡片可以先于铃铛拿到结果:
    // 用户点完「发送反馈」/「结束」之后这一帧才落地。run 已是终态,不可能再有
    // 合法的新一轮,所以它必须当场被收掉 —— 既不进铃铛,也不响。
    await render();
    await act(async () => { latest.markReviewRunRead('run-1', { runEnded: true }); });

    await pushSse(row({ id: 'late', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1', created_at: 7 }));

    expect(latest.unreadCount).toBe(0);
    expect(latest.notifications[0].read_at).not.toBeNull();
    expect(api.markNotificationRead).toHaveBeenCalledWith('late');
    expect(played.srcs).toEqual([]);
  });

  it('answers a consumed run in a hydration response that lands after the click', async () => {
    // 初始请求在 mount 时就发出,但可以晚于用户操作才返回 —— SSE 不是唯一入口。
    let resolveHydration: (rows: ServerNotification[]) => void = () => {};
    api.getNotifications.mockReturnValue(new Promise((r) => { resolveHydration = r; }));
    await render();
    await act(async () => { latest.markReviewRunRead('run-1', { runEnded: true }); });

    await act(async () => {
      resolveHydration([row({ id: 'late', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1' })]);
    });

    expect(latest.unreadCount).toBe(0);
    expect(latest.notifications[0].read_at).not.toBeNull();
    expect(api.markNotificationRead).toHaveBeenCalledWith('late');
  });

  it('does not let a late hydration response resurrect a row the SSE path already answered', async () => {
    // 合并时服务器行压过本地行,所以迟到的初始响应必须自己也认得 consumed。
    let resolveHydration: (rows: ServerNotification[]) => void = () => {};
    api.getNotifications.mockReturnValue(new Promise((r) => { resolveHydration = r; }));
    await render();
    await act(async () => { latest.markReviewRunRead('run-1', { runEnded: true }); });
    await pushSse(row({ id: 'late', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1' }));
    expect(latest.unreadCount).toBe(0);

    await act(async () => {
      resolveHydration([row({ id: 'late', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1' })]);
    });

    expect(latest.unreadCount).toBe(0);
    expect(latest.notifications[0].read_at).not.toBeNull();
  });

  it('leaves an unrelated unread row in a late hydration response alone', async () => {
    let resolveHydration: (rows: ServerNotification[]) => void = () => {};
    api.getNotifications.mockReturnValue(new Promise((r) => { resolveHydration = r; }));
    await render();
    await act(async () => { latest.markReviewRunRead('run-1', { runEnded: true }); });

    await act(async () => {
      resolveHydration([row({ id: 'other', kind: 'review_ready', session_id: 'rev2', workflow_run_id: 'run-2' })]);
    });

    expect(latest.unreadCount).toBe(1);
    expect(api.markNotificationRead).not.toHaveBeenCalled();
  });

  it('still raises the bell for the next round after finalize consumed the current one', async () => {
    // finalize 让 run 继续跑:这一轮的结论算看过了,下一轮必须照常亮。
    api.getNotifications.mockResolvedValue([
      row({ id: 'r1', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1', created_at: 1 }),
    ]);
    await render();
    await act(async () => { latest.markReviewRunRead('run-1', { runEnded: false }); });
    expect(latest.unreadCount).toBe(0);

    await pushSse(row({ id: 'r2', kind: 'review_ready', session_id: 'rev', workflow_run_id: 'run-1', created_at: 2 }));

    expect(latest.unreadCount).toBe(1);
    expect(latest.notifications.find((n) => n.id === 'r2')?.read_at).toBeNull();
    expect(played.srcs).toEqual([SOUND_FOR_KIND.review_ready]);
  });

  it('leaves an unrelated run\'s late milestone alone', async () => {
    await render();
    await act(async () => { latest.markReviewRunRead('run-1', { runEnded: true }); });

    await pushSse(row({ id: 'other', kind: 'review_ready', session_id: 'rev2', workflow_run_id: 'run-2', created_at: 7 }));

    expect(latest.unreadCount).toBe(1);
    expect(api.markNotificationRead).not.toHaveBeenCalled();
  });

  it('markReviewRunRead does not re-send a read call for rows already read', async () => {
    api.getNotifications.mockResolvedValue([
      row({ id: 'r1', kind: 'review_ready', workflow_run_id: 'run-1', read_at: 99 }),
    ]);
    await render();
    await act(async () => { latest.markReviewRunRead('run-1'); });
    expect(api.markNotificationRead).not.toHaveBeenCalled();
  });

  describe('reconnect catch-up', () => {
    it('re-reads the inbox and sounds a milestone the dropped stream swallowed', async () => {
      await render();
      api.getNotifications.mockResolvedValue([row({ id: 'missed', created_at: Date.now() - 30_000 })]);
      await reconnect();
      expect(latest.notifications.map((n) => n.id)).toEqual(['missed']);
      expect(played.srcs).toEqual([SOUND_URLS.completion]);
    });

    it('adds a stale milestone to the bell silently — a late cue means nothing', async () => {
      await render();
      api.getNotifications.mockResolvedValue([
        row({ id: 'old', created_at: Date.now() - CATCH_UP_SOUND_WINDOW_MS - 1_000 }),
      ]);
      await reconnect();
      expect(latest.notifications.map((n) => n.id)).toEqual(['old']);
      expect(played.srcs).toEqual([]);
    });

    it('does not re-sound rows this browser already heard', async () => {
      const now = Date.now();
      api.getNotifications.mockResolvedValue([row({ id: 'hydrated', created_at: now })]);
      await render();
      await pushSse(row({ id: 'live', created_at: now }));
      played.srcs = [];
      api.getNotifications.mockResolvedValue([
        row({ id: 'hydrated', created_at: now }),
        row({ id: 'live', created_at: now }),
      ]);
      await reconnect();
      expect(played.srcs).toEqual([]);
    });

    it('collapses several missed milestones into one cue, the newest one\'s', async () => {
      await render();
      const now = Date.now();
      api.getNotifications.mockResolvedValue([
        row({ id: 'b', kind: 'session_failed', session_id: 's2', created_at: now - 1_000 }),
        row({ id: 'a', kind: 'session_result_ready', session_id: 's1', created_at: now - 20_000 }),
      ]);
      await reconnect();
      expect(latest.notifications).toHaveLength(2);
      expect(played.srcs).toEqual([SOUND_URLS.failure]);
    });

    it('stays silent for a missed milestone already read elsewhere', async () => {
      await render();
      api.getNotifications.mockResolvedValue([row({ id: 'r', created_at: Date.now(), read_at: Date.now() })]);
      await reconnect();
      expect(played.srcs).toEqual([]);
    });

    it('retries a failed catch-up read without waiting for another reconnect', async () => {
      await render();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        api.getNotifications
          .mockRejectedValueOnce(new Error('503'))
          .mockResolvedValueOnce([row({ id: 'missed', created_at: Date.now() - 10_000 })]);
        await reconnect();
        expect(played.srcs).toEqual([]);

        await act(async () => { await vi.advanceTimersByTimeAsync(CATCH_UP_RETRY_DELAYS_MS[0]); });
        expect(latest.notifications.map((n) => n.id)).toEqual(['missed']);
        expect(played.srcs).toEqual([SOUND_URLS.completion]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('gives up after the bounded retries', async () => {
      await render();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        api.getNotifications.mockReset();
        api.getNotifications.mockRejectedValue(new Error('offline'));
        await reconnect();
        const total = CATCH_UP_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
        await act(async () => { await vi.advanceTimersByTimeAsync(total * 2); });
        expect(api.getNotifications).toHaveBeenCalledTimes(1 + CATCH_UP_RETRY_DELAYS_MS.length);
      } finally {
        vi.useRealTimers();
      }
    });

    function setVisibility(state: DocumentVisibilityState) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    }

    afterEach(() => {
      // Drop the own-property override so the jsdom default applies again.
      delete (document as { visibilityState?: unknown }).visibilityState;
    });

    it('stays silent for a missed milestone of the session already on screen, and reads it', async () => {
      setVisibility('visible');
      await render('s1');
      api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: Date.now() - 5_000 })]);
      await reconnect();
      expect(api.markNotificationRead).toHaveBeenCalledWith('x');
      expect(latest.unreadCount).toBe(0);
      expect(played.srcs).toEqual([]);
    });

    it('still cues when that session is on screen in a hidden tab', async () => {
      setVisibility('visible');
      await render('s1');
      setVisibility('hidden');
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        // Finished while the tab was hidden — the stream delivers it, but
        // nobody is looking.
        const finishedAt = Date.now() - 10_000;
        await render('s1', finishedAt);
        api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: finishedAt })]);
        await reconnect();
        expect(played.srcs).toEqual([SOUND_URLS.completion]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stays silent when the user viewed the session after it finished, then moved on', async () => {
      setVisibility('visible');
      const finishedAt = Date.now() - 30_000;
      await render('s1');
      await rerender('s2');
      api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: finishedAt })]);
      await reconnect();
      expect(api.markNotificationRead).toHaveBeenCalledWith('x');
      expect(played.srcs).toEqual([]);
    });

    it('cues, and leaves unread, a milestone newer than the result on screen', async () => {
      // A page whose last delivered result predates the milestone — a cached
      // transcript, or a stream that went quiet before the turn ended.
      setVisibility('visible');
      const shownAt = Date.now() - 60_000;
      await render('s1', shownAt);
      api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: Date.now() - 10_000 })]);
      await reconnect();
      expect(played.srcs).toEqual([SOUND_URLS.completion]);
      expect(latest.unreadCount).toBe(1);
      expect(api.markNotificationRead).not.toHaveBeenCalledWith('x');
    });

    it('treats a milestone seconds newer than the shown result as unseen', async () => {
      // The stream delivered a result at T, then dropped; another turn ended
      // (here, failed fast) at T+3s. The page still shows T's result.
      setVisibility('visible');
      const shownAt = Date.now() - 10_000;
      await render('s1', shownAt);
      api.getNotifications.mockResolvedValue([
        row({ id: 'fast', kind: 'session_failed', session_id: 's1', created_at: shownAt + 3_000 }),
      ]);
      await reconnect();
      expect(played.srcs).toEqual([SOUND_URLS.failure]);
      expect(latest.unreadCount).toBe(1);
      expect(api.markNotificationRead).not.toHaveBeenCalledWith('fast');
    });

    it('reads it once the stream delivers that result', async () => {
      setVisibility('visible');
      const createdAt = Date.now() - 10_000;
      await render('s1', Date.now() - 60_000);
      api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: createdAt })]);
      await reconnect();
      expect(api.markNotificationRead).not.toHaveBeenCalledWith('x');

      await rerender('s1', Date.now());
      expect(api.markNotificationRead).toHaveBeenCalledWith('x');
    });

    it('cues for a session viewed only while its transcript showed it running (page passes null)', async () => {
      // Disconnect → finish on the server → the user moves on → reconnect.
      // The frozen "running" transcript never made the session active, so
      // leaving it records nothing.
      setVisibility('visible');
      await render(null);
      await rerender('s2');
      api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: Date.now() - 30_000 })]);
      await reconnect();
      expect(played.srcs).toEqual([SOUND_URLS.completion]);
      expect(latest.unreadCount).toBe(1);
      expect(api.markNotificationRead).not.toHaveBeenCalledWith('x');
    });

    it('cues when the user last viewed the session before it finished', async () => {
      setVisibility('visible');
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await render('s1');
        await rerender('s2');
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        api.getNotifications.mockResolvedValue([row({ id: 'x', session_id: 's1', created_at: Date.now() - 10_000 })]);
        await reconnect();
        expect(played.srcs).toEqual([SOUND_URLS.completion]);
        expect(latest.unreadCount).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('ignores branch:activity entirely — no bell entry, no sound', async () => {
    await render();
    await act(async () => {
      stream.listener?.({
        type: 'branch:activity', projectId: 'p1', branch: 'dev',
        activity: 'completed', since: Date.now(), sessionId: 's1',
      });
    });
    expect(latest.notifications).toEqual([]);
    expect(played.srcs).toEqual([]);
  });
});
