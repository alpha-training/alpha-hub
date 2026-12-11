// src/pages/Quiz.jsx
import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { db } from "../firebase";
import { addDoc, collection, getDocs, query, where } from "firebase/firestore";
import { QUIZ_CONFIG, QUESTION_POOLS, LIVE_CHECKER_API } from "../config";
import LiveCheckerQuestion from "../components/LiveCheckerQuestion";
import { fetchLiveQuestions } from "../api/liveQuestions";
import InlinePrompt from "../components/InlinePrompt";

const toMillis = (t) =>
  typeof t?.toMillis === "function" ? t.toMillis() : new Date(t || 0).getTime() || 0;

/**
 * Order live questions for one user: those they've never had in a quiz first
 * (newest first; the checker lists questions oldest first), then the rest by
 * when they last had them, longest ago first. If their history can't be read,
 * falls back to newest first.
 */
async function orderUnseenFirst(liveQs, uid) {
  const newestFirst = [...liveQs].reverse();
  const lastSeen = new Map(); // "live_<id>" -> ms of the latest quiz it was in
  try {
    const snap = await getDocs(query(collection(db, "quizResults"), where("uid", "==", uid)));
    snap.forEach((d) => {
      const r = d.data();
      const at = toMillis(r.startedAt) || toMillis(r.finishedAt);
      (r.results || []).forEach((res) => {
        const id = res?.questionId;
        if (typeof id === "string" && id.startsWith("live_") && at > (lastSeen.get(id) ?? -1))
          lastSeen.set(id, at);
      });
    });
  } catch (e) {
    console.error("Failed to load quiz history for unseen-first:", e);
    return newestFirst;
  }
  const unseen = newestFirst.filter((q) => !lastSeen.has(q.id));
  const seen = newestFirst
    .filter((q) => lastSeen.has(q.id))
    .sort((a, b) => lastSeen.get(a.id) - lastSeen.get(b.id));
  return [...unseen, ...seen];
}

export default function Quiz({ user, profile }) {
  const navigate = useNavigate();
  const location = useLocation();

  const topics = useMemo(
    () => location.state?.topics ?? ["git", "linux", "q"],
    [location.state?.topics]
  );
  const topicsKey = useMemo(() => topics.join("|"), [topics]);

  // Chosen on the Home page: how many questions, and whether to put unseen live questions first
  const questionCount = useMemo(() => {
    const n = Math.floor(Number(location.state?.questionCount));
    return n > 0 ? n : QUIZ_CONFIG.questionsPerAttempt;
  }, [location.state?.questionCount]);
  const unseenFirst = !!location.state?.unseenFirst;

  // ✅ If quiz is ONLY live-checker -> hide/disable global timer
  const isLiveOnly = useMemo(() => {
    const t = (topics || []).map(String);
    return t.length === 1 && t[0] === "live";
  }, [topics]);

  useEffect(() => {
    if (!user) navigate("/", { replace: true });
  }, [user, navigate]);

  const [questions, setQuestions] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);

  const [selectedById, setSelectedById] = useState({});
  const [answeredById, setAnsweredById] = useState({});

  const [attemptById, setAttemptById] = useState({});
  const [liveStatusById, setLiveStatusById] = useState({});
  const [liveAttemptsUsedById, setLiveAttemptsUsedById] = useState({});

  const [globalTimeLeft, setGlobalTimeLeft] = useState(null);
  const [startedAt, setStartedAt] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [enteredAtMs, setEnteredAtMs] = useState(Date.now());
  const [questionTimeLeftById, setQuestionTimeLeftById] = useState({});
  const [transitionLock, setTransitionLock] = useState(false);

  const currentIndexRef = useRef(currentIndex);
  const questionsRef = useRef(questions);

  // ✅ IMPORTANT: refs to avoid stale state during auto-submit on last question
  const selectedByIdRef = useRef(selectedById);
  const answeredByIdRef = useRef(answeredById);
  const attemptByIdRef = useRef(attemptById);
  const liveStatusByIdRef = useRef(liveStatusById);
  const liveAttemptsUsedByIdRef = useRef(liveAttemptsUsedById);

  useEffect(() => {
    currentIndexRef.current = currentIndex;
  }, [currentIndex]);
  useEffect(() => {
    questionsRef.current = questions;
  }, [questions]);

  useEffect(() => {
    selectedByIdRef.current = selectedById;
  }, [selectedById]);
  useEffect(() => {
    answeredByIdRef.current = answeredById;
  }, [answeredById]);
  useEffect(() => {
    attemptByIdRef.current = attemptById;
  }, [attemptById]);
  useEffect(() => {
    liveStatusByIdRef.current = liveStatusById;
  }, [liveStatusById]);
  useEffect(() => {
    liveAttemptsUsedByIdRef.current = liveAttemptsUsedById;
  }, [liveAttemptsUsedById]);

  // ✅ helper setters that update state + ref in sync (prevents last-question race)
  const setLiveStatus = useCallback((qid, nextStatusObj) => {
    setLiveStatusById((prev) => {
      const next = { ...prev, [qid]: nextStatusObj };
      liveStatusByIdRef.current = next;
      return next;
    });
  }, []);

  const setLiveAttemptsUsed = useCallback((qid, nextUsed) => {
    setLiveAttemptsUsedById((prev) => {
      const next = { ...prev, [qid]: nextUsed };
      liveAttemptsUsedByIdRef.current = next;
      return next;
    });
  }, []);

  const perTypeSeconds = QUIZ_CONFIG.timePerQuestionSecondsByType || {
    mcq: 15,
    live: 20,
  };

  const defaultLiveAttemptsLimit =
    Number(QUIZ_CONFIG.attemptsLimitByType?.live ?? 2) || 2;

  const getAttemptsLimit = (q) => {
    const n = Number(q?.tries);
    if (Number.isFinite(n) && n > 0) return n;
    return defaultLiveAttemptsLimit;
  };

  const getQuestionSeconds = (q) => {
    const t = q.type || "mcq";
    if (t === "live") {
      const s = Number(q?.seconds);
      if (Number.isFinite(s) && s > 0) return s;
    }
    return Number(perTypeSeconds[t] ?? 15) || 15;
  };

  const formatTime = (sec) => {
    const safe = Number.isFinite(sec) ? sec : 0;
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  };

  const fetchLivePrompt = useCallback(async (apiId) => {
    if (!apiId) return "";
    const res = await fetch(`${LIVE_CHECKER_API}/format/${apiId}`, {
      method: "POST",
    });
    if (!res.ok) return "";
    const data = await res.json().catch(() => null);
    const r =
      data?.result && typeof data.result === "object" ? data.result : data;
    const prompt = r?.prompt ?? r?.question ?? r?.title ?? r?.name ?? "";
    return prompt ? String(prompt) : "";
  }, []);

  const fetchLiveFormat = useCallback(async (apiId) => {
    if (!apiId) return { prompt: "", alfs: "" };

    try {
      const res = await fetch(`${LIVE_CHECKER_API}/format/${apiId}`, {
        method: "POST",
      });
      if (!res.ok) return { prompt: "", alfs: "" };

      const data = await res.json().catch(() => null);
      const r =
        data?.result && typeof data.result === "object" ? data.result : data;

      return {
        prompt: String(r?.prompt ?? r?.question ?? r?.title ?? r?.name ?? "").trim(),
        alfs: String(r?.alfs ?? "").trim(),
      };
    } catch {
      return { prompt: "", alfs: "" };
    }
  }, []);

  const sanitizeForFirestore = useCallback((value) => {
    if (value === undefined) return null;
    if (value === null) return null;

    if (Array.isArray(value)) return value.map((v) => sanitizeForFirestore(v));
    if (value instanceof Date) return value;

    if (typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = sanitizeForFirestore(v);
      return out;
    }
    return value;
  }, []);

  const handleSubmit = useCallback(
    async (reason = "manual") => {
      if (isSubmitting || !questions.length || !user || !startedAt) return;

      setIsSubmitting(true);

      // ✅ read latest values from refs (fixes last-question stale state)
      const latestSelectedById = selectedByIdRef.current || {};
      const latestAnsweredById = answeredByIdRef.current || {};
      const latestAttemptById = attemptByIdRef.current || {};
      const latestLiveStatusById = liveStatusByIdRef.current || {};
      const latestLiveAttemptsUsedById = liveAttemptsUsedByIdRef.current || {};

      const patchedQuestions = await Promise.all(
        questions.map(async (q) => {
          if (q.type !== "live") return q;

          const text = (q.question || "").trim();
          const looksMissing = !text || text === String(q.apiId || "").trim();

          const { prompt, alfs } = await fetchLiveFormat(q.apiId);

          return {
            ...q,
            question: (!looksMissing || !prompt) ? q.question : prompt,
            alfs: alfs || q.alfs || "",
          };
        })
      );

      const totalTimeAllowedInSeconds = patchedQuestions.reduce(
        (acc, q) => acc + getQuestionSeconds(q),
        0
      );

      const finishedAt =
        reason === "timeout"
          ? new Date(startedAt.getTime() + totalTimeAllowedInSeconds * 1000)
          : new Date();

      let durationSeconds = Math.round((finishedAt - startedAt) / 1000);
      durationSeconds = Math.min(durationSeconds, totalTimeAllowedInSeconds);

      let score = 0,
        correctCount = 0,
        wrongCount = 0,
        skippedCount = 0;

      const perQuestionResults = patchedQuestions.map((q) => {
        const type = q.type || "mcq";

        if (type === "live") {
          const statusObj = latestLiveStatusById[q.id] || { status: "idle" };
          const attempt = latestAttemptById[q.id] || "";

          let isCorrect = false;

          if (!attempt.trim()) {
            skippedCount++;
            score += QUIZ_CONFIG.scoring.skipped;
          } else if (statusObj.status === "correct") {
            isCorrect = true;
            correctCount++;
            score += QUIZ_CONFIG.scoring.correct;
          } else {
            wrongCount++;
            score += QUIZ_CONFIG.scoring.wrong;
          }

          return {
            questionId: q.id,
            questionText:
              q.question && String(q.question).trim()
                ? q.question
                : q.apiId || q.id,
            type: "live",
            apiId: q.apiId || null,
            attempt,
            alfs: q.alfs || "",
            liveStatus: statusObj,
            attemptsUsed: Number(latestLiveAttemptsUsedById[q.id] ?? 0),
            attemptsLimit: getAttemptsLimit(q),
            seconds: getQuestionSeconds(q),
            isCorrect,
          };
        }

        const correctIds = (q.options || [])
          .filter((o) => o.isCorrect)
          .map((o) => o.id);

        const picked = latestSelectedById[q.id] || [];
        const pickedSet = new Set(picked);

        const wasAnswered =
          latestAnsweredById[q.id] !== undefined
            ? Boolean(latestAnsweredById[q.id])
            : picked.length > 0;

        let isCorrect = false;

        if (!wasAnswered) {
          skippedCount++;
          score += QUIZ_CONFIG.scoring.skipped;
        } else {
          const exactMatch =
            picked.length === correctIds.length &&
            correctIds.every((id) => pickedSet.has(id));

          if (exactMatch) {
            isCorrect = true;
            correctCount++;
            score += QUIZ_CONFIG.scoring.correct;
          } else {
            wrongCount++;
            score += QUIZ_CONFIG.scoring.wrong;
          }
        }

        return {
          questionId: q.id,
          questionText:
            q.question && String(q.question).trim() ? q.question : q.id,
          type: "mcq",
          options: q.options,
          correctOptionIds: correctIds,
          selectedOptionIds: picked,
          wasAnswered,
          isCorrect,
          seconds: getQuestionSeconds(q),
        };
      });

      const attemptedCount = (patchedQuestions.length || 0) - skippedCount;

      const payload = sanitizeForFirestore({
        uid: user.uid,
        email: user.email,
        userFirstName: profile?.firstName || null,
        userLastName: profile?.lastName || null,

        topics,
        score,
        totalQuestions: patchedQuestions.length,
        attemptedCount,
        correctCount,
        wrongCount,
        skippedCount,
        startedAt,
        finishedAt,
        durationSeconds,
        reason,

        results: perQuestionResults,
        liveAttempts: latestAttemptById,
        liveStatuses: latestLiveStatusById,
        liveAttemptsUsed: latestLiveAttemptsUsedById,
      });

      await addDoc(collection(db, "quizResults"), payload);

      navigate("/results", {
        replace: true,
        state: {
          ...payload,
          startedAtLocal: startedAt.toISOString(),
          finishedAtLocal: finishedAt.toISOString(),
        },
      });
    },
    [
      isSubmitting,
      questions,
      user,
      startedAt,
      fetchLiveFormat,
      profile?.firstName,
      profile?.lastName,
      topics,
      navigate,
      sanitizeForFirestore,
    ]
  );

  const scheduleAutoAdvance = useCallback(
    (delayMs = 900) => {
      setTransitionLock(true);

      window.setTimeout(() => {
        const idx = currentIndexRef.current;
        const qs = questionsRef.current;
        const isLast = idx >= qs.length - 1;

        setTransitionLock(false);

        if (isLast) handleSubmit("auto-advance");
        else setCurrentIndex((i) => Math.min(i + 1, qs.length - 1));
      }, delayMs);
    },
    [handleSubmit]
  );

  useEffect(() => {
    let cancelled = false;

    const build = async () => {
      let pool = [];

      topics.forEach((t) => {
        if (t !== "live" && QUESTION_POOLS[t]) pool.push(...QUESTION_POOLS[t]);
      });

      // live questions in "unseen first" order for this user
      let liveOrder = [];

      if (topics.includes("live")) {
        try {
          const liveQs = await fetchLiveQuestions();
          if (unseenFirst && user?.uid) liveOrder = await orderUnseenFirst(liveQs, user.uid);

          if (isLiveOnly && !unseenFirst) {
            // half the newest, half a random draw from the rest
            const TOTAL = questionCount;
            const LAST_N = Math.ceil(TOTAL / 2);

            if (liveQs.length <= TOTAL) pool.push(...liveQs);
            else {
              const lastN = liveQs.slice(-LAST_N);
              const remaining = liveQs.slice(0, liveQs.length - LAST_N);
              const randomRest = [...remaining].sort(() => Math.random() - 0.5).slice(0, TOTAL - LAST_N);
              pool.push(...lastN, ...randomRest);
            }
          } else {
            pool.push(...liveQs);
          }
        } catch (e) {
          console.error("Failed to load live questions:", e);
        }
      }

      const map = new Map();
      pool.forEach((q) => {
        const key = (q.type === "live" ? q.apiId : q.id || q.question || "")
          .toString()
          .trim()
          .toLowerCase();
        if (!map.has(key)) map.set(key, q);
      });

      const uniqueQuestions = Array.from(map.values());
      const shuffled = [...uniqueQuestions].sort(() => Math.random() - 0.5);
      const sliceCount = Math.min(questionCount, shuffled.length);

      let picked = shuffled.slice(0, sliceCount);
      if (unseenFirst && liveOrder.length) {
        if (isLiveOnly) {
          // the questions this user has never had (newest first), then the longest unseen
          picked = liveOrder.slice(0, sliceCount);
        } else {
          // mixed topics: the live slots get the user's least recently seen live questions
          const liveSlots = picked.flatMap((q, i) => (q.type === "live" ? [i] : []));
          liveSlots.forEach((slot, j) => {
            picked[slot] = liveOrder[j];
          });
        }
      }

      const normalized = picked.map((q, qi) => {
        const qid = q.id || `q_${qi}`;
        const type = q.type || "mcq";

        if (type === "live") return { ...q, id: qid, type: "live", options: [] };

        const shuffledOptions = [...(q.options || [])]
          .map((opt, oi) => ({
            id: opt.id || `${qid}_opt_${oi}`,
            text: opt.text ?? "",
            isCorrect: !!opt.isCorrect,
          }))
          .sort(() => Math.random() - 0.5);

        return { ...q, id: qid, type: "mcq", options: shuffledOptions };
      });

      if (cancelled) return;

      setQuestions(normalized);
      setCurrentIndex(0);

      setSelectedById({});
      setAnsweredById({});
      setAttemptById({});
      setLiveStatusById({});
      setLiveAttemptsUsedById({});
      setQuestionTimeLeftById({});
      setTransitionLock(false);
      setIsSubmitting(false);

      // also reset refs
      selectedByIdRef.current = {};
      answeredByIdRef.current = {};
      attemptByIdRef.current = {};
      liveStatusByIdRef.current = {};
      liveAttemptsUsedByIdRef.current = {};

      const now = new Date();
      setStartedAt(now);

      const total = normalized.reduce((acc, q) => acc + getQuestionSeconds(q), 0);
      setGlobalTimeLeft(isLiveOnly ? null : total);

      const liveOnes = normalized.filter((q) => q.type === "live" && q.apiId);
      Promise.all(
        liveOnes.map(async (q) => {
          const prompt = await fetchLivePrompt(q.apiId);
          return { id: q.id, apiId: q.apiId, prompt };
        })
      ).then((arr) => {
        if (cancelled) return;

        setQuestions((prev) =>
          prev.map((x) => {
            const hit = arr.find((a) => a.id === x.id);
            if (!hit?.prompt) return x;

            const existing = String(x.question || "").trim();
            const apiId = String(x.apiId || "").trim();
            const shouldPatch = !existing || (apiId && existing === apiId);

            return shouldPatch ? { ...x, question: hit.prompt } : x;
          })
        );
      });

      setEnteredAtMs(Date.now());
    };

    build();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topicsKey, fetchLivePrompt, isLiveOnly, questionCount, unseenFirst, user?.uid]);

  const totalQuestions = questions.length;
  const currentQuestion = questions[currentIndex];

  useEffect(() => {
    setEnteredAtMs(Date.now());

    if (currentQuestion?.type === "live") {
      const qid = currentQuestion.id;
      setQuestionTimeLeftById((prev) => {
        if (prev[qid] != null) return prev;
        return { ...prev, [qid]: getQuestionSeconds(currentQuestion) };
      });
    }
  }, [currentIndex, currentQuestion]);

  useEffect(() => {
    if (isLiveOnly) return;
    if (globalTimeLeft === null) return;
    if (globalTimeLeft <= 0) return;

    const interval = setInterval(() => {
      setGlobalTimeLeft((t) => (t > 0 ? t - 1 : 0));
    }, 1000);

    return () => clearInterval(interval);
  }, [globalTimeLeft, isLiveOnly]);

  useEffect(() => {
    if (isLiveOnly) return;
    if (globalTimeLeft === 0) handleSubmit("timeout");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globalTimeLeft, isLiveOnly]);

  useEffect(() => {
    if (!currentQuestion) return;
    if (currentQuestion.type !== "live") return;

    const qid = currentQuestion.id;

    const status = liveStatusById[qid]?.status || "idle";
    const alreadyDone = status === "correct" || status === "timeout";
    if (alreadyDone) return;

    const left = Number(questionTimeLeftById[qid]);
    if (!Number.isFinite(left)) return;
    if (left <= 0) return;

    if (transitionLock) return;

    const interval = setInterval(() => {
      setQuestionTimeLeftById((prev) => {
        const cur = Number(prev[qid]);
        if (!Number.isFinite(cur)) return prev;
        const next = Math.max(0, cur - 1);
        return { ...prev, [qid]: next };
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [currentQuestion, questionTimeLeftById, liveStatusById, transitionLock]);

  useEffect(() => {
    if (!currentQuestion) return;
    if (currentQuestion.type !== "live") return;

    const qid = currentQuestion.id;
    const left = Number(questionTimeLeftById[qid]);
    if (!Number.isFinite(left)) return;

    const status = liveStatusById[qid]?.status || "idle";
    if (status === "correct" || status === "timeout") return;

    if (left === 0) {
      setLiveStatus(qid, { status: "timeout", message: "Timed out" });
      scheduleAutoAdvance(900);
    }
  }, [currentQuestion, questionTimeLeftById, liveStatusById, scheduleAutoAdvance, setLiveStatus]);

  const toggleOption = (questionId, optionId) => {
    setSelectedById((prev) => {
      const existing = new Set(prev[questionId] || []);
      existing.has(optionId) ? existing.delete(optionId) : existing.add(optionId);
      return { ...prev, [questionId]: Array.from(existing) };
    });
  };

  const runLive = async (question) => {
    const qid = question.id;
    const apiId = question.apiId;

    const limit = getAttemptsLimit(question);
    const used = Number(liveAttemptsUsedByIdRef.current[qid] ?? 0);

    const currentStatus = liveStatusByIdRef.current[qid]?.status || "idle";
    if (currentStatus === "correct" || currentStatus === "timeout") return;

    if (used >= limit) {
      setLiveStatus(qid, { status: "error", message: "No attempts left." });
      scheduleAutoAdvance(900);
      return;
    }

    const attempt = (attemptByIdRef.current[qid] || "").trim();
    if (!attempt) {
      setLiveStatus(qid, { status: "error", message: "Type an answer first." });
      return;
    }

    if (!apiId) {
      setLiveStatus(qid, { status: "error", message: "Missing apiId for this question." });
      return;
    }

    setLiveStatus(qid, { status: "running" });

    try {
      const res = await fetch(`${LIVE_CHECKER_API}/check/${apiId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attempt }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Check failed (${res.status}): ${text.slice(0, 120)}`);
      }

      const data = await res.json();
      const nextUsed = used + 1;
      setLiveAttemptsUsed(qid, nextUsed);

      const result = data?.result;

      if (result === "Success") {
        setLiveStatus(qid, { status: "correct" });
        scheduleAutoAdvance(900);
      } else {
        const noAttemptsLeftAfter = nextUsed >= limit;

        setLiveStatus(qid, {
          status: "incorrect",
          message: result || "Incorrect",
        });

        if (noAttemptsLeftAfter) scheduleAutoAdvance(900);
      }
    } catch (e) {
      setLiveStatus(qid, {
        status: "error",
        message: e?.message || "API error. Is the live-checker backend running?",
      });
    }
  };

  if (!user) return null;

  if (!questions.length) {
    return (
      <div className="min-h-[calc(100vh-56px)] flex items-center justify-center text-gray-300 pt-20">
        No questions available.
      </div>
    );
  }

  if (!currentQuestion) {
    return (
      <div className="min-h-[calc(100vh-56px)] flex items-center justify-center text-gray-300 pt-20">
        Loading quiz...
      </div>
    );
  }

  const isMCQ = (currentQuestion.type || "mcq") === "mcq";

  const attemptsUsed = Number(liveAttemptsUsedById[currentQuestion.id] ?? 0);
  const attemptsLimit = getAttemptsLimit(currentQuestion);
  const attemptsLeft = Math.max(0, attemptsLimit - attemptsUsed);
  const isOutOfAttempts = attemptsLeft === 0;

  const liveStatusObj = liveStatusById[currentQuestion.id] || { status: "idle" };
  const liveStatus = liveStatusObj.status || "idle";
  const liveIsCorrect = !isMCQ && liveStatus === "correct";
  const liveIsTimedOut = !isMCQ && liveStatus === "timeout";

  const isLast = currentIndex === totalQuestions - 1;

  const hasMCQSelection =
    isMCQ && (selectedById[currentQuestion.id]?.length ?? 0) > 0;

  const nextDisabled = !isMCQ
    ? ((!liveIsCorrect && !isOutOfAttempts && !liveIsTimedOut) || transitionLock)
    : transitionLock || !hasMCQSelection;

  const skipDisabled = transitionLock;
  const submitDisabled = isSubmitting || transitionLock;

  const containerWidth = isMCQ ? "max-w-4xl" : "max-w-7xl";
  const railTopClass = isLiveOnly ? "top-39" : "top-44";

  const qTimeLeft =
    currentQuestion.type === "live"
      ? questionTimeLeftById[currentQuestion.id]
      : null;

  const qTimeTotal =
    currentQuestion.type === "live" ? getQuestionSeconds(currentQuestion) : null;

  const liveLocked = transitionLock || liveIsTimedOut;

  const goNext = () => {
    if (currentQuestion?.type === "mcq") {
      setAnsweredById((p) => ({ ...p, [currentQuestion.id]: true }));
    }
    currentIndex < totalQuestions - 1 && setCurrentIndex((i) => i + 1);
  };

  const goBack = () => currentIndex > 0 && setCurrentIndex((i) => i - 1);

  const skipQuestion = () => {
    if (currentIndex >= totalQuestions - 1) return;
    if (!currentQuestion) return;

    if (currentQuestion.type === "mcq") {
      setAnsweredById((p) => ({ ...p, [currentQuestion.id]: false }));
    }

    if (!isLiveOnly) {
      const qSec = getQuestionSeconds(currentQuestion);
      const elapsed = (Date.now() - enteredAtMs) / 1000;
      const remainingForThisQ = Math.max(0, Math.ceil(qSec - elapsed));
      setGlobalTimeLeft((t) => Math.max(0, (t ?? 0) - remainingForThisQ));
    }

    setCurrentIndex((i) => i + 1);
  };

  return (
    <div className="min-h-[calc(100vh-56px)] bg-[#03080B] text-white pt-10 pb-6 px-4 flex justify-center">
      <div className={`w-full ${containerWidth} grid grid-cols-[minmax(0,1fr)_140px] gap-6`}>
        <div className="space-y-3">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
            <div className="flex-1">
              <div className="flex justify-between text-sm md:text-base text-gray-400 mb-1">
                <span>
                  Question {currentIndex + 1} / {totalQuestions}
                </span>
              </div>

              <div className="h-2 rounded-full bg-gray-800 overflow-hidden">
                <div
                  className="h-full bg-blue-500 transition-all"
                  style={{ width: `${Math.round(((currentIndex + 1) / totalQuestions) * 100)}%` }}
                />
              </div>
            </div>

            <div className="w-full md:w-auto">
              <div className="grid grid-cols-3 items-center w-full md:min-w-[520px]">
                <div className="justify-self-start" />
                <div className="justify-self-center text-sm font-mono text-gray-300">
                  {!isLiveOnly ? (
                    <>
                      Time left:{" "}
                      <span className="font-semibold text-blue-400">
                        {formatTime(globalTimeLeft ?? 0)}
                      </span>
                    </>
                  ) : null}
                </div>
                <div className="justify-self-end" />
              </div>
            </div>
          </div>

          <div className="bg-gray-800/60 border border-gray-700 rounded-xl px-4 py-3 space-y-3">
            {isMCQ ? (
              <h2 className="text-sm md:text-base text-gray-300">
                <InlinePrompt value={currentQuestion.questionParts ?? currentQuestion.question} />
              </h2>
            ) : null}

            {isMCQ ? (
              <>
                <p className="text-xs text-gray-400">
                  Select all answers you believe are correct.
                </p>

                <div className="space-y-3 mt-1">
                  {currentQuestion.options.map((opt) => {
                    const picked = selectedById[currentQuestion.id] || [];
                    return (
                      <label
                        key={opt.id}
                        className="flex items-center gap-3 px-3 py-2 rounded-lg border border-gray-700 bg-gray-950/60 hover:bg-gray-800/70 cursor-pointer text-xs md:text-sm font-mono whitespace-pre-wrap"
                      >
                        <input
                          type="checkbox"
                          className="h-4 w-4 accent-blue-500"
                          checked={picked.includes(opt.id)}
                          onChange={() => toggleOption(currentQuestion.id, opt.id)}
                        />
                        <span>{opt.text}</span>
                      </label>
                    );
                  })}
                </div>
              </>
            ) : (
              <LiveCheckerQuestion
                question={currentQuestion}
                attempt={attemptById[currentQuestion.id] || ""}
                onAttemptChange={(val) =>
                  setAttemptById((p) => ({ ...p, [currentQuestion.id]: val }))
                }
                status={liveStatusObj}
                onRun={() => runLive(currentQuestion)}
                attemptsLeft={attemptsLeft}
                attemptsLimit={attemptsLimit}
                questionTimeLeft={qTimeLeft}
                questionTimeTotal={qTimeTotal}
                locked={liveLocked}
                onPromptLoaded={(prompt) => {
                  const p = String(prompt || "").trim();
                  if (!p) return;

                  setQuestions((prev) =>
                    prev.map((q) =>
                      q.id === currentQuestion.id && q.question !== p
                        ? { ...q, question: p }
                        : q
                    )
                  );
                }}
              />
            )}
          </div>
        </div>

        <aside className={`sticky ${railTopClass} h-fit`}>
          <div className="space-y-2">
            {!isLast ? (
              <button
                onClick={goNext}
                disabled={nextDisabled || isSubmitting}
                className="w-full px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-700 transition cursor-pointer disabled:opacity-40 disabled:hover:bg-blue-600"
              >
                Next
              </button>
            ) : (
              <button
                onClick={() => handleSubmit("manual")}
                className="w-full px-4 py-2 rounded-md bg-green-600 hover:bg-green-700 cursor-pointer transition disabled:opacity-40 disabled:hover:bg-green-600"
                disabled={submitDisabled}
              >
                {isSubmitting ? "Submitting..." : "Submit"}
              </button>
            )}

            <button
              onClick={skipQuestion}
              disabled={skipDisabled || isSubmitting}
              className="w-full px-4 py-2 rounded-md bg-gray-700 cursor-pointer disabled:opacity-40"
            >
              Skip
            </button>

            <button
              onClick={goBack}
              disabled={currentIndex === 0 || isSubmitting || transitionLock}
              className="w-full px-4 py-2 rounded-md cursor-pointer bg-gray-700 disabled:opacity-40"
            >
              Back
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}
