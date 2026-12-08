"use client";

import { useState, useTransition, useEffect, useLayoutEffect, useRef } from "react";
import { Card } from "@/components/card";
import { useToast } from "@/components/ui/toast";
import {
  type CoachMessage,
  type CoachSessionSummary,
  endCoachSession,
  sendCoachReply,
  updateCoachMessage,
  deleteCoachMessage,
  getOlderCoachMessages,
} from "@/lib/actions/coach-chat";
import { COACH_MESSAGE_DELETED } from "@/lib/coach/message-constants";
import { ChatImage, uploadChatImage } from "@/components/chat/chat-image";
import { useCoachMessagesRealtime } from "@/lib/hooks/use-coach-messages-realtime";
import { useTypingIndicator } from "@/lib/hooks/use-typing-indicator";
import { renderWithSeparators } from "@/lib/coach/thread-render";
import { RealtimeStatusDot } from "@/components/realtime-status-dot";
import { TypingDots } from "@/components/chat/typing-dots";
import { supabase } from "@/lib/supabase";

interface Props {
  sessionId: string;
  userId: string;
  initialHasOlder: boolean;
  sessions: CoachSessionSummary[];
  initialMessages: CoachMessage[];
  activeSession: CoachSessionSummary | null;
}

export function CoachReplyClient({
  sessionId,
  userId,
  initialHasOlder,
  sessions,
  initialMessages,
  activeSession: initActive,
}: Props) {
  const [activeSession, setActiveSession] =
    useState<CoachSessionSummary | null>(initActive);
  const sessionIdsForRealtime = activeSession ? [activeSession.id] : [];
  const { messages, setMessages, confirmOptimistic, status } = useCoachMessagesRealtime(
    initialMessages,
    sessionIdsForRealtime,
  );
  const [input, setInput] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [pending, startTransition] = useTransition();
  const toast = useToast();
  const scrollRef = useRef<HTMLDivElement>(null);
  // 500개 한도 밖의 이전 메시지 — 전송 후 서버 재조회로 messages가 갈려도 유지되게 따로 보관
  const [older, setOlder] = useState<CoachMessage[]>([]);
  const [hasOlder, setHasOlder] = useState(initialHasOlder);
  const heightBeforePrepend = useRef<number | null>(null);

  // J5 / F154 — 어드민 측: user의 typing 감지 + 자기 입력 시 broadcast
  const { othersTyping, notifyTyping } = useTypingIndicator(
    activeSession?.id ?? null,
    "coach",
  );

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages.length, othersTyping]);

  // 이전 메시지를 위에 붙인 뒤에도 보던 위치 유지
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || heightBeforePrepend.current === null) return;
    el.scrollTop += el.scrollHeight - heightBeforePrepend.current;
    heightBeforePrepend.current = null;
  }, [older.length]);

  // K7·F154 — 어드민이 진입·새 사용자 메시지 도착 시 user 메시지 일괄 읽음 처리
  useEffect(() => {
    if (!activeSession?.id) return;
    const hasUnreadUser = messages.some(
      (m) => m.sender_role === "user" && m.session_id === activeSession.id,
    );
    if (!hasUnreadUser) return;
    void supabase.rpc("mark_user_messages_read", { p_session_id: activeSession.id });
    // messages.length로 새 메시지 도착 감지 — messages 자체는 deps 불필요
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSession?.id, messages.length]);

  // 진입한 [id]가 현재 활성 세션인 경우에만 종료 버튼 + 입력창 노출
  const canEnd = activeSession?.id === sessionId;
  const targetSessionId = activeSession?.id ?? sessionId;

  const rendered = renderWithSeparators(sessions, [...older, ...messages]);

  function handleLoadOlder() {
    const oldest = older[0] ?? messages[0];
    if (!oldest) return;
    startTransition(async () => {
      const r = await getOlderCoachMessages(userId, oldest.created_at);
      if (!r.ok) {
        toast.show(r.error, "error");
        return;
      }
      heightBeforePrepend.current = scrollRef.current?.scrollHeight ?? null;
      setOlder((prev) => [...r.messages, ...prev]);
      setHasOlder(r.hasOlder);
    });
  }

  function handleSend() {
    if (!input.trim() || !activeSession) return;
    const content = input.trim();
    const tempId = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const optimistic: CoachMessage = {
      id: tempId,
      sender_role: "coach",
      content,
      created_at: new Date().toISOString(),
      session_id: activeSession.id,
    };
    setMessages((prev) => [...prev, optimistic]);
    setInput("");
    startTransition(async () => {
      const r = await sendCoachReply(activeSession.id, content);
      if (!r.ok) {
        toast.show(r.error, "error");
        setMessages((prev) => prev.filter((m) => m.id !== tempId));
        setInput(content);
        return;
      }
      confirmOptimistic(tempId, { ...r.message, session_id: activeSession.id });
    });
  }

  function handleImageSelect(file: File | null) {
    if (!file || !activeSession) return;
    const tempId = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const optimistic: CoachMessage = {
      id: tempId,
      sender_role: "coach",
      content: "📷 사진 전송 중...",
      created_at: new Date().toISOString(),
      session_id: activeSession.id,
    };
    setMessages((prev) => [...prev, optimistic]);
    startTransition(async () => {
      const up = await uploadChatImage(activeSession.id, file);
      const r = up.ok
        ? await sendCoachReply(activeSession.id, "", up.imageKey)
        : up;
      if (!r.ok) {
        toast.show(r.error, "error");
        setMessages((prev) => prev.filter((m) => m.id !== tempId));
        return;
      }
      confirmOptimistic(tempId, { ...r.message, session_id: activeSession.id });
    });
  }

  function startEdit(m: CoachMessage) {
    setEditingId(m.id);
    setEditText(m.content);
  }

  function handleEditSave() {
    if (!editingId || !editText.trim()) return;
    const id = editingId;
    const content = editText.trim();
    startTransition(async () => {
      const r = await updateCoachMessage(id, content);
      if (!r.ok) {
        toast.show(r.error, "error");
        return;
      }
      setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, content } : m)));
      setOlder((prev) => prev.map((m) => (m.id === id ? { ...m, content } : m)));
      setEditingId(null);
      toast.show("메시지를 수정했어요", "success");
    });
  }

  function handleDelete(m: CoachMessage) {
    if (!confirm("이 메시지를 삭제할까요? 사용자 화면에는 '삭제된 메시지입니다'로 표시돼요.")) return;
    startTransition(async () => {
      const r = await deleteCoachMessage(m.id);
      if (!r.ok) {
        toast.show(r.error, "error");
        return;
      }
      setMessages((prev) =>
        prev.map((p) => (p.id === m.id ? { ...p, content: COACH_MESSAGE_DELETED } : p)),
      );
      setOlder((prev) =>
        prev.map((p) => (p.id === m.id ? { ...p, content: COACH_MESSAGE_DELETED } : p)),
      );
      toast.show("메시지를 삭제했어요", "success");
    });
  }

  function handleEnd() {
    if (!confirm("이 대화를 종료할까요?")) return;
    startTransition(async () => {
      const r = await endCoachSession(targetSessionId);
      if (!r.ok) {
        toast.show(r.error, "error");
        return;
      }
      setActiveSession(null);
      toast.show("대화를 종료했어요", "success");
    });
  }

  return (
    <Card className="p-0 overflow-hidden">
      <div className="px-4 py-3 border-b border-gs-line-soft flex justify-between items-center bg-gs-surface-muted">
        <div className="text-sm font-bold flex items-center gap-2">
          <span>{activeSession ? "대화 진행 중" : "대화 기록"}</span>
          {activeSession && <RealtimeStatusDot status={status} />}
        </div>
        {canEnd && (
          <button
            type="button"
            onClick={handleEnd}
            disabled={pending}
            className="text-xs text-gs-muted hover:text-gs-text"
          >
            대화 종료
          </button>
        )}
      </div>
      {activeSession && status === "disconnected" && (
        <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 flex items-center justify-between">
          <span>실시간 연결이 끊어졌어요. 새 메시지가 안 보일 수 있어요.</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="font-bold underline"
          >
            새로고침
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        className="h-[480px] overflow-y-auto px-4 py-4 space-y-3"
      >
        {hasOlder && (
          <div className="text-center">
            <button
              type="button"
              onClick={handleLoadOlder}
              disabled={pending}
              className="px-3 py-1.5 rounded-[10px] border border-gs-line-soft text-xs font-bold text-gs-text hover:bg-gs-surface-muted disabled:opacity-50"
            >
              {pending ? "불러오는 중..." : "이전 대화 더 보기"}
            </button>
          </div>
        )}
        {rendered.length === 0 ? (
          <div className="text-center text-gs-muted text-sm py-12">
            아직 메시지가 없어요.
          </div>
        ) : (
          rendered.map((item, idx) =>
            item.kind === "sep" ? (
              <div
                key={`sep-${item.sessionId}-${idx}`}
                className="text-center text-[11px] text-gs-muted py-2"
              >
                {item.label}
              </div>
            ) : (
              <div
                key={item.m.id}
                className={`flex ${item.m.sender_role === "coach" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[80%] px-3 py-2 rounded-[14px] text-sm whitespace-pre-wrap ${
                    item.m.sender_role === "coach"
                      ? "bg-gs-blue text-white"
                      : "bg-gs-surface-muted border border-gs-line-soft"
                  }`}
                >
                  {editingId === item.m.id ? (
                    <div className="w-[420px] max-w-full">
                      <textarea
                        value={editText}
                        onChange={(e) => setEditText(e.target.value)}
                        rows={4}
                        className="w-full px-2 py-1.5 rounded-[8px] border border-white/40 bg-white text-gs-navy text-sm focus:outline-none"
                        aria-label="메시지 수정"
                      />
                      <div className="flex gap-2 mt-1 justify-end">
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          disabled={pending}
                          className="px-2 py-0.5 rounded bg-white/20 text-white text-xs"
                        >
                          취소
                        </button>
                        <button
                          type="button"
                          onClick={handleEditSave}
                          disabled={pending || !editText.trim()}
                          className="px-2 py-0.5 rounded bg-white text-gs-blue text-xs font-bold disabled:opacity-50"
                        >
                          저장
                        </button>
                      </div>
                    </div>
                  ) : item.m.content === COACH_MESSAGE_DELETED ? (
                    <span className="italic opacity-70">{COACH_MESSAGE_DELETED}</span>
                  ) : item.m.image_key ? (
                    <ChatImage imageKey={item.m.image_key} />
                  ) : (
                    item.m.content
                  )}
                  <div
                    className={`text-[10px] mt-1 flex items-center gap-2 ${item.m.sender_role === "coach" ? "text-white/70" : "text-gs-muted"}`}
                  >
                    <span>
                      {item.m.sender_role === "user" ? "사용자 · " : "코치 · "}
                      {new Date(item.m.created_at).toLocaleString("ko-KR", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                    {item.m.sender_role === "coach" &&
                      !item.m.id.startsWith("tmp-") &&
                      item.m.content !== COACH_MESSAGE_DELETED &&
                      editingId !== item.m.id && (
                        <span className="flex gap-1.5">
                          {!item.m.image_key && (
                            <button
                              type="button"
                              onClick={() => startEdit(item.m)}
                              disabled={pending}
                              className="underline hover:text-white"
                            >
                              수정
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDelete(item.m)}
                            disabled={pending}
                            className="underline hover:text-white"
                          >
                            삭제
                          </button>
                        </span>
                      )}
                  </div>
                </div>
              </div>
            ),
          )
        )}
        {activeSession && othersTyping && (
          <div className="flex justify-start">
            <TypingDots label="사용자 입력 중" />
          </div>
        )}
      </div>

      {activeSession && (
        <div className="border-t border-gs-line-soft p-3 flex gap-2 items-center">
          <input
            type="text"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              notifyTyping();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder="답변을 입력하세요..."
            disabled={pending}
            className="flex-1 min-w-0 px-3 py-2 rounded-[10px] border border-gs-line-soft text-sm focus:outline-none focus:ring-2 focus:ring-gs-blue/40"
          />
          <label
            className={`shrink-0 px-2.5 py-2 rounded-[10px] border border-gs-line-soft text-base cursor-pointer ${pending ? "opacity-50 pointer-events-none" : "hover:bg-gs-surface-muted"}`}
            aria-label="사진 첨부"
            title="사진 첨부 (10MB 이하)"
          >
            📷
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              className="hidden"
              disabled={pending}
              onChange={(e) => {
                handleImageSelect(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
            />
          </label>
          <button
            type="button"
            onClick={handleSend}
            disabled={pending || !input.trim()}
            className="shrink-0 whitespace-nowrap px-4 py-2 rounded-[10px] bg-gs-blue text-white text-sm font-bold disabled:opacity-50"
          >
            답변 전송
          </button>
        </div>
      )}
    </Card>
  );
}
