import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError, apiFetch } from "../api";
import { Button } from "@/components/ui/button";
import { DifficultyToggle, type Difficulty } from "@/components/DifficultyToggle";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  ChevronLeft,
  Check,
  Plus,
  X,
  Loader2,
  CheckCircle2,
  Pencil,
  Sparkles,
  LayoutGrid,
  AlertCircle,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface Question {
  value: 100 | 200 | 300 | 400 | 500;
  clue: string;
  answer: string;
  bankOrigin?: {
    bankVersion: string;
    questionId: string;
    revision: string;
    aliases: string[];
    generated?: { sourceTitle: string; sourceUrl: string };
  };
}

interface Category {
  name: string;
  slug: string;
  /** Steers generation; shown only here in the editor, never to players. */
  hint?: string;
  questions: Question[];
}

interface GameSet {
  setId: string;
  title: string;
  categories: Category[];
}

const VALUES: Question["value"][] = [100, 200, 300, 400, 500];

const MAX_CATEGORY_NAME = 80;
const MAX_CATEGORY_HINT = 200;
const EDITOR_DIALOG_CLASS = "w-[calc(100%_-_2rem)] max-h-[calc(100dvh_-_2rem)] overflow-y-auto overscroll-contain rounded-3xl bg-navy-3";
const EDITOR_DIFFICULTY_CLASS = "flex-col gap-3 sm:flex-row [&_p]:text-on-surface-variant [&_button[aria-checked=false]]:text-on-surface-variant";
type GenerationTarget = "board" | "surprise" | { slug: string };

function isGeneratedBoard(value: unknown): value is { categories: Category[]; repeatedParticipantHistory: boolean } {
  if (!value || typeof value !== "object" || !("categories" in value) ||
      !Array.isArray(value.categories) || value.categories.length !== 5 ||
      !("repeatedParticipantHistory" in value) || typeof value.repeatedParticipantHistory !== "boolean") return false;
  const slugs = new Set<string>();
  return value.categories.every((category: unknown) => {
    if (!category || typeof category !== "object" || !("name" in category) ||
        typeof category.name !== "string" || !category.name.trim() ||
        !("slug" in category) || typeof category.slug !== "string" || !category.slug.trim() ||
        slugs.has(category.slug) || !("questions" in category) ||
        !Array.isArray(category.questions) || category.questions.length !== VALUES.length) return false;
    slugs.add(category.slug);
    const values = new Set<number>();
    return category.questions.every((question: unknown) => {
      if (!question || typeof question !== "object" || !("value" in question) ||
          typeof question.value !== "number" || !VALUES.some(value => value === question.value) ||
          values.has(question.value) || !("clue" in question) || typeof question.clue !== "string" ||
          !question.clue.trim() || !("answer" in question) || typeof question.answer !== "string" ||
          !question.answer.trim()) return false;
      values.add(question.value);
      return true;
    });
  });
}

function slugify(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function questionReady(question: Question | undefined): boolean {
  return !!question?.clue.trim() && !!question.answer.trim();
}

function emptyValues(category: Category): Question["value"][] {
  return VALUES.filter(value => {
    const question = category.questions.find(item => item.value === value);
    return !question || (!question.clue.trim() && !question.answer.trim());
  });
}

function generationError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.body.reason === "wordplay") return "This topic needs custom clues. Write your own or try a subject-based category.";
    if (error.body.reason === "no-questions") {
      return error.body.hinted
        ? "Not enough matching clues were found. Try rewording the hint or a broader topic."
        : "Not enough matching clues were found. Add a private hint or try a broader topic.";
    }
    if (error.body.reason === "source-unavailable") return "Clue sources are temporarily unavailable. Please try again in a minute.";
    if (error.status === 429) return "Please wait a moment before generating more clues.";
    if (error.status < 500) return error.message;
  }
  return fallback;
}

export default function SetBuilder() {
  const { setId } = useParams<{ setId: string }>();
  const [gameSet, setGameSet] = useState<GameSet | null>(null);
  const [editingQ, setEditingQ] = useState<{
    catSlug: string;
    value: number;
  } | null>(null);
  const [qForm, setQForm] = useState({ clue: "", answer: "" });
  const [saveError, setSaveError] = useState("");
  const [newCatName, setNewCatName] = useState("");
  const [newCatHint, setNewCatHint] = useState("");
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [categoryMode, setCategoryMode] = useState<"manual" | "generate">("manual");
  const [categoryError, setCategoryError] = useState("");
  const [editingCategory, setEditingCategory] = useState<string | null>(null);
  const [hintForm, setHintForm] = useState("");
  const [generationTarget, setGenerationTarget] = useState<GenerationTarget | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generationMessage, setGenerationMessage] = useState("");
  const [messageIsError, setMessageIsError] = useState(false);
  const [generationDetails, setGenerationDetails] = useState<string[]>([]);
  const [difficulty, setDifficulty] = useState<Difficulty>("party");
  const generationStatusRef = useRef<HTMLDivElement>(null);
  const boardHeadingRef = useRef<HTMLHeadingElement>(null);
  const dialogReturnFocus = useRef<HTMLElement | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [reportState, setReportState] = useState<"idle" | "sending" | "sent">("idle");

  useEffect(() => {
    let cancelled = false;
    apiFetch<GameSet>(`/sets/${setId}`)
      .then(value => { if (!cancelled) setGameSet(value); })
      .catch(error => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : "Could not load the board.");
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [setId]);

  function openCategoryDialog() {
    rememberDialogFocus();
    setCategoryError("");
    setCategoryOpen(true);
  }

  function rememberDialogFocus() {
    dialogReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  function restoreDialogFocus(event: Event) {
    event.preventDefault();
    const target = dialogReturnFocus.current;
    if (target?.isConnected && !target.matches(":disabled, [aria-disabled='true']")) target.focus({ preventScroll: true });
    else boardHeadingRef.current?.focus({ preventScroll: true });
  }

  function openGeneration(target: GenerationTarget) {
    rememberDialogFocus();
    setGenerationTarget(target);
  }

  async function submitCategory(e: React.FormEvent) {
    e.preventDefault();
    if (!newCatName.trim() || generating || saving || editingQ) return;
    if (categoryMode === "generate") {
      await generateCategory({ name: newCatName.trim(), hint: newCatHint.trim() });
      return;
    }
    const slug = slugify(newCatName);
    const hint = newCatHint.trim();
    const cat: Category = { name: newCatName.trim(), slug, ...(hint ? { hint } : {}), questions: [] };
    setSaving(true);
    setCategoryError("");
    try {
      await apiFetch(`/sets/${setId}/categories`, {
        method: "POST",
        body: JSON.stringify(cat),
      });
      setGameSet((prev) =>
        prev ? { ...prev, categories: [...prev.categories, cat] } : prev,
      );
      setNewCatName("");
      setNewCatHint("");
      setCategoryOpen(false);
      showMessage("", false);
    } catch (error) {
      setCategoryError(error instanceof Error ? error.message : "Could not add the category. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  async function deleteCategory(slug: string) {
    if (generating || saving || editingQ) return;
    if (!confirm("Delete this category and all its questions?")) return;
    setSaving(true);
    setCategoryError("");
    try {
      await apiFetch(`/sets/${setId}/categories/${slug}`, { method: "DELETE" });
      setGameSet((prev) =>
        prev ? { ...prev, categories: prev.categories.filter((c) => c.slug !== slug) } : prev,
      );
      setEditingCategory(null);
      showMessage("", false);
    } catch (error) {
      setCategoryError(error instanceof Error ? error.message : "Could not delete the category. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  function showMessage(message: string, isError: boolean) {
    setGenerationMessage(message);
    setMessageIsError(isError);
    if (isError && message) {
      requestAnimationFrame(() => generationStatusRef.current?.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
        block: "nearest",
      }));
    }
  }

  function openCategorySettings(cat: Category) {
    if (generating || saving || editingQ) return;
    rememberDialogFocus();
    setCategoryError("");
    setHintForm(cat.hint ?? "");
    setEditingCategory(cat.slug);
  }

  async function saveHint(event: React.FormEvent) {
    event.preventDefault();
    const cat = gameSet?.categories.find(item => item.slug === editingCategory);
    if (!cat || generating || saving) return;
    const hint = hintForm.replace(/\s+/g, " ").trim();
    const updated: Category = { name: cat.name, slug: cat.slug, ...(hint ? { hint } : {}), questions: cat.questions };
    setSaving(true);
    setCategoryError("");
    try {
      const saved = await apiFetch<Category>(`/sets/${setId}/categories/${cat.slug}`, {
        method: "PUT",
        body: JSON.stringify({ ...updated, expectedCategory: cat }),
      });
      setGameSet((prev) => prev ? { ...prev, categories: prev.categories.map((c) => c.slug === cat.slug ? saved : c) } : prev);
      setEditingCategory(null);
      showMessage("", false);
    } catch (error) {
      setCategoryError(error instanceof Error ? error.message : "Could not save the hint. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  async function generateCategory(options: { slug?: string; name?: string; hint?: string } = {}) {
    if (generating || saving || editingQ) return;
    const { slug, name, hint } = options;
    const previousCategory = gameSet?.categories.find(category => category.slug === slug);
    const previousCount = previousCategory?.questions.filter(questionReady).length ?? 0;
    setCategoryOpen(false);
    setGenerationTarget(null);
    setGenerating(true);
    showMessage(slug ? `Filling empty clues in “${previousCategory?.name}”…` : name ? `Creating “${name}”…` : "Finding a surprise category…", false);
    setGenerationDetails([]);
    setSuggestions([]);
    try {
      const path = slug
        ? `/sets/${setId}/categories/${encodeURIComponent(slug)}/generate`
        : `/sets/${setId}/generate-category`;
      const result = await apiFetch<{
        category: Category;
        missingValues?: number[];
        generatedCount?: number;
        repeatedParticipantHistory: boolean;
        interpretation?: string;
      }>(path, {
        method: "POST", body: JSON.stringify({ ...(name ? { name } : {}), ...(hint ? { hint } : {}), difficulty }),
      });
      setGameSet((prev) => prev ? {
        ...prev,
        categories: slug
          ? prev.categories.map((cat) => cat.slug === slug ? result.category : cat)
          : [...prev.categories, result.category],
      } : prev);
      if (name) {
        setNewCatName("");
        setNewCatHint("");
      }
      const readyCount = VALUES.filter(value => questionReady(result.category.questions.find(question => question.value === value))).length;
      const addedCount = readyCount - previousCount;
      const remaining = VALUES.length - readyCount;
      const missing = remaining ? ` ${remaining} ${remaining === 1 ? "slot still needs" : "slots still need"} a clue.` : "";
      const repeated = result.repeatedParticipantHistory ? " Some clues were reused from an earlier game." : "";
      showMessage(`Added ${addedCount} ${addedCount === 1 ? "clue" : "clues"} to “${result.category.name}”.${missing}${repeated}`, false);
      setGenerationDetails([
        ...(result.interpretation ? [`Topic understood as: ${result.interpretation}`] : []),
        ...(result.missingValues?.length ? [`Empty slots: ${result.missingValues.map(value => `$${value}`).join(", ")}. Try filling them again or write your own clues.`] : []),
      ]);
    } catch (error) {
      const offered = error instanceof ApiError && Array.isArray(error.body.suggestions)
        ? error.body.suggestions.filter((item): item is string => typeof item === "string") : [];
      setSuggestions(offered);
      showMessage(generationError(error, "Could not generate clues. Please try again."), true);
      setGenerationDetails(error instanceof Error ? [error.message] : []);
    } finally {
      setGenerating(false);
    }
  }

  async function generateBoard() {
    if (generating || saving || editingQ) return;
    setGenerationTarget(null);
    setGenerating(true);
    showMessage("Creating your board…", false);
    setGenerationDetails([]);
    setSuggestions([]);
    try {
      const result = await apiFetch<unknown>(
        `/sets/${setId}/generate-board`, { method: "POST", body: JSON.stringify({ difficulty }) },
      );
      if (!isGeneratedBoard(result)) {
        showMessage("We couldn’t confirm the new board. Refresh this page to check whether it was saved.", true);
        return;
      }
      setGameSet((prev) => prev ? { ...prev, categories: result.categories } : prev);
      showMessage(`Your 5-category board is ready to review.${result.repeatedParticipantHistory ? " Some clues were reused from an earlier game." : ""}`, false);
    } catch (error) {
      showMessage(generationError(error, "Could not generate the board. Please try again."), true);
      setGenerationDetails(error instanceof Error ? [error.message] : []);
    } finally {
      setGenerating(false);
    }
  }

  function openQuestionEditor(catSlug: string, value: number) {
    if (generating || saving) return;
    rememberDialogFocus();
    const cat = gameSet?.categories.find((c) => c.slug === catSlug);
    const existing = cat?.questions.find((q) => q.value === value);
    setSaveError("");
    setReportState("idle");
    setQForm({ clue: existing?.clue ?? "", answer: existing?.answer ?? "" });
    setEditingQ({ catSlug, value });
  }

  async function saveQuestion(e: React.FormEvent) {
    e.preventDefault();
    if (!editingQ) return;
    await persistQuestion({
      value: editingQ.value as Question["value"],
      clue: qForm.clue,
      answer: qForm.answer,
    });
  }

  async function deleteQuestion() {
    if (!editingQ || !confirm(`Delete the $${editingQ.value} clue? The slot will be empty so you can write or generate a new one.`)) return;
    await persistQuestion(null);
  }

  async function persistQuestion(replacement: Question | null) {
    if (!editingQ || !gameSet) return;
    setSaving(true);
    const cat = gameSet.categories.find((c) => c.slug === editingQ.catSlug)!;
    const newQuestions: Question[] = [
      ...cat.questions.filter((q) => q.value !== editingQ.value),
      ...(replacement ? [replacement] : []),
    ].sort((a, b) => a.value - b.value);
    const updatedCat: Category = { ...cat, questions: newQuestions };
    setSaveError("");
    try {
      const saved = await apiFetch<Category>(`/sets/${setId}/categories/${editingQ.catSlug}`, {
        method: "PUT",
        body: JSON.stringify({ ...updatedCat, expectedCategory: cat }),
      });
      setGameSet((prev) =>
        prev
          ? {
              ...prev,
              categories: prev.categories.map((c) =>
                c.slug === editingQ.catSlug ? saved : c,
              ),
            }
          : prev,
      );
      setEditingQ(null);
      showMessage("", false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save the question.");
    } finally {
      setSaving(false);
    }
  }

  const editingCat = editingQ ? gameSet?.categories.find(category => category.slug === editingQ.catSlug) : undefined;
  const editingQuestion = editingCat?.questions.find(question => question.value === editingQ?.value);
  const editingOrigin = editingQuestion?.bankOrigin;

  async function reportQuestion(questionId: string) {
    setReportState("sending");
    try {
      await apiFetch("/questions/report", { method: "POST", body: JSON.stringify({ questionId, reason: "wrong-answer" }) });
      setReportState("sent");
    } catch (error) {
      setReportState("idle");
      setSaveError(error instanceof Error ? error.message : "Could not send the report.");
    }
  }

  const totalQuestions = gameSet?.categories.reduce((sum, category) =>
    sum + VALUES.filter(value => questionReady(category.questions.find(question => question.value === value))).length, 0) ?? 0;
  const totalPossible = (gameSet?.categories.length ?? 0) * VALUES.length;
  const isComplete = totalPossible > 0 && totalQuestions === totalPossible;
  const busy = generating || saving;
  const settingsCategory = gameSet?.categories.find(category => category.slug === editingCategory);
  const fillingCategory = typeof generationTarget === "object" && generationTarget
    ? gameSet?.categories.find(category => category.slug === generationTarget.slug) : undefined;
  const generationTitle = generationTarget === "board" ? "Generate a full board"
    : generationTarget === "surprise" ? "Surprise me with a category" : "Fill empty clues";

  function renderGenerationStatus() {
    if (!generationMessage) return null;
    return (
      <div
        ref={generationStatusRef}
        className={cn(
          "mb-6 flex items-start gap-3 rounded-2xl px-4 py-3 scroll-mt-20",
          messageIsError ? "bg-red-500/10 text-red-300" : "bg-secondary/5 text-on-surface",
        )}
      >
        {generating ? <Loader2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-secondary" />
          : messageIsError ? <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          : <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />}
        <div className="min-w-0 flex-1">
          <p role={messageIsError ? "alert" : "status"} className="text-sm leading-relaxed">
            {generationMessage}
          </p>
          {suggestions.length > 0 && !generating && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="text-xs text-on-surface-variant">Try another topic:</span>
              {suggestions.map(suggestion => (
                <Button
                  key={suggestion}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-w-full whitespace-normal rounded-full"
                  disabled={busy || !!editingQ || !!gameSet?.categories.some(cat => cat.name.toLowerCase() === suggestion.toLowerCase())}
                  onClick={() => void generateCategory({ name: suggestion })}
                >
                  {suggestion}
                </Button>
              ))}
            </div>
          )}
          {generationDetails.length > 0 && !generating && (
            <details className="mt-2 text-xs text-on-surface-variant">
              <summary className="w-fit cursor-pointer rounded-sm hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary">
                {messageIsError ? "Error details" : "Generation details"}
              </summary>
              <div className="mt-2 space-y-1 leading-relaxed break-words">
                {generationDetails.map((detail, index) => <p key={index}>{detail}</p>)}
              </div>
            </details>
          )}
        </div>
        {!generating && (
          <Button type="button" variant="ghost" size="icon" className="-mr-2 -mt-1 h-8 w-8 shrink-0" aria-label="Dismiss generation message"
            onClick={() => { setGenerationMessage(""); setSuggestions([]); setGenerationDetails([]); }}>
            <X aria-hidden="true" className="h-4 w-4" />
          </Button>
        )}
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16 text-center">
        <AlertCircle aria-hidden="true" className="mx-auto mb-4 h-8 w-8 text-tertiary" />
        <h1 className="font-display text-2xl font-bold text-gold">Could not load your board</h1>
        <p role="alert" className="my-4 text-sm text-on-surface-variant">{loadError}</p>
        <Button onClick={() => window.location.reload()} variant="outline">Try again</Button>
      </div>
    );
  }

  if (loading || !gameSet) {
    return (
      <div role="status" className="flex items-center justify-center gap-3 py-24 text-on-surface-variant">
        <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" /> Loading your board…
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-10">
      <Link to="/sets" className="mb-6 inline-flex items-center gap-1 text-sm text-on-surface-variant hover:text-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold">
        <ChevronLeft aria-hidden="true" className="h-4 w-4" /> My Sets
      </Link>
      <header className="mb-8 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-3">
        <div className="min-w-0">
          <p className="mb-2 font-display text-xs font-bold uppercase tracking-[0.25em] text-secondary">The writer’s room</p>
          <h1 className="font-display text-3xl font-black italic tracking-tight text-gold break-words sm:text-5xl">
            {gameSet.title}
          </h1>
        </div>
        <Button variant="gold" size="lg" asChild className="shrink-0 rounded-full px-6 aria-disabled:pointer-events-none aria-disabled:opacity-50">
          <Link to="/sets" aria-disabled={busy} onClick={event => { if (busy) event.preventDefault(); }}>
            <span className="inline-flex items-center gap-2 text-navy"><Check aria-hidden="true" className="h-4 w-4" /> Done</span>
          </Link>
        </Button>
        <p className="col-span-2 text-sm text-on-surface-variant">Your changes save automatically.</p>
      </header>

      <section aria-labelledby="board-heading">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 id="board-heading" ref={boardHeadingRef} tabIndex={-1}
              className="w-fit rounded-sm font-display text-lg font-extrabold uppercase tracking-wide text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary">Your board</h2>
            <p className={cn("mt-1 flex items-center gap-1.5 text-sm tabular-nums", isComplete ? "text-secondary" : "text-on-surface-variant")}>
              {isComplete ? <><CheckCircle2 aria-hidden="true" className="h-4 w-4" /> Ready to host · {totalQuestions} clues</>
                : totalPossible ? `${totalQuestions} of ${totalPossible} clues ready` : "Make it yours, one category at a time."}
            </p>
          </div>
          {gameSet.categories.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="ghost" disabled={busy} className="rounded-full text-secondary hover:text-secondary"
                onClick={() => openGeneration("surprise")}>
                <Sparkles aria-hidden="true" className="h-4 w-4" />
                <span className="hidden sm:inline">Surprise category</span><span className="sm:hidden">Surprise me</span>
              </Button>
              <Button type="button" variant="outline" disabled={busy} className="rounded-full" onClick={openCategoryDialog}>
                <Plus aria-hidden="true" className="h-4 w-4" /> Add category
              </Button>
            </div>
          )}
        </div>
        {renderGenerationStatus()}
      {gameSet.categories.length > 0 ? (
        <div role="region" aria-label="Editable question board" tabIndex={0}
          className="-mx-4 overflow-x-auto px-1 pb-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary sm:-mx-3">
          <table
            className="w-full table-fixed border-separate border-spacing-3"
            style={{ minWidth: `${gameSet.categories.length * 180}px` }}
          >
            <caption className="sr-only">Choose a dollar value to write or edit a clue. Category settings contain private hints.</caption>
            <thead>
              <tr>
                {gameSet.categories.map((cat) => (
                  <th key={cat.slug} scope="col" className="rounded-3xl bg-[#301a4d] px-3 py-3 text-center align-top">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => openCategorySettings(cat)}
                      aria-label={`Category settings for ${cat.name}`}
                      className="group flex min-h-14 w-full items-center justify-center gap-2 rounded-xl px-1 text-gold hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold disabled:opacity-50"
                    >
                      <span className="line-clamp-3 min-w-0 break-words font-display text-xs font-extrabold uppercase leading-snug tracking-wide">{cat.name}</span>
                      <Pencil aria-hidden="true" className="h-3 w-3 shrink-0 text-on-surface-variant group-hover:text-gold" />
                    </button>
                    {emptyValues(cat).length > 0 ? (
                      <button type="button" disabled={busy} onClick={() => openGeneration({ slug: cat.slug })}
                        aria-label={`Fill empty clues in ${cat.name}`}
                        className="mt-1 inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-secondary hover:bg-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary disabled:opacity-50">
                        <Sparkles aria-hidden="true" className="h-3 w-3" /> Fill blanks
                      </button>
                    ) : <span className="mt-1 block h-9" aria-hidden="true" />}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {VALUES.map((val) => (
                <tr key={val}>
                  {gameSet.categories.map((cat) => {
                    const q = cat.questions.find((q) => q.value === val);
                    const filled = questionReady(q);
                    return (
                      <td key={cat.slug}>
                        <button type="button" disabled={busy} onClick={() => openQuestionEditor(cat.slug, val)}
                          aria-label={`${filled ? "Edit" : q ? "Finish" : "Add"} ${cat.name} $${val} clue`}
                          className={cn(
                            "group relative flex h-20 w-full flex-col items-center justify-center gap-1 rounded-3xl border text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold focus-visible:ring-offset-2 focus-visible:ring-offset-navy disabled:opacity-50",
                            filled ? "border-secondary/15 bg-surface-2 text-secondary hover:border-secondary/50 hover:bg-surface-bright"
                              : "border-dashed border-outline-variant/60 bg-navy-2/30 text-on-surface-variant hover:border-secondary/60 hover:bg-surface-2",
                          )}>
                          {filled && <Check aria-hidden="true" className="absolute right-3 top-3 h-3.5 w-3.5 text-secondary/60" />}
                          <span className="font-display text-3xl font-black tabular-nums">${val}</span>
                          {!filled && <span className="text-[11px] font-medium">{q ? "Finish clue" : "Add clue"}</span>}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="flex min-h-96 flex-col items-center justify-center py-12 text-center">
          <div className="mb-6 flex h-20 w-20 -rotate-6 items-center justify-center rounded-3xl bg-secondary/10 text-secondary">
            <LayoutGrid aria-hidden="true" className="h-9 w-9" />
          </div>
          <h3 className="font-display text-3xl font-black tracking-tight text-gold">Every great game starts here.</h3>
          <p className="mt-3 max-w-sm text-sm leading-relaxed text-on-surface-variant">
            Choose your own topics, or let us make a full board for you.
          </p>
          <div className="mt-7 flex flex-wrap justify-center gap-3">
            <Button type="button" variant="gold" size="lg" className="rounded-full" disabled={busy} onClick={openCategoryDialog}>
              <Plus aria-hidden="true" className="h-4 w-4" /> Add a category
            </Button>
            <Button type="button" variant="outline" size="lg" className="rounded-full" disabled={busy} onClick={() => openGeneration("board")}>
              <Sparkles aria-hidden="true" className="h-4 w-4" /> Generate a full board
            </Button>
          </div>
          <Button type="button" variant="ghost" className="mt-3 rounded-full text-on-surface-variant" disabled={busy} onClick={() => openGeneration("surprise")}>
            Surprise me with one category
          </Button>
        </div>
      )}
        {gameSet.categories.length > 0 && <p className="mt-3 text-center text-xs text-on-surface-variant">
          {gameSet.categories.length > 1 && <span className="sm:hidden">Scroll sideways for more categories. </span>}
          Choose a tile to write or edit a clue.
        </p>}
      </section>

      <Dialog open={categoryOpen} onOpenChange={open => { if (!saving) setCategoryOpen(open); }}>
        <DialogContent className={EDITOR_DIALOG_CLASS} onCloseAutoFocus={restoreDialogFocus}>
          <DialogHeader>
            <DialogTitle className="text-2xl font-black text-gold">Add a category</DialogTitle>
            <DialogDescription>Pick a topic, then choose how to fill it.</DialogDescription>
          </DialogHeader>
          <form onSubmit={submitCategory} className="space-y-5">
            <div className="flex gap-1 rounded-full bg-navy-2 p-1" aria-label="How to fill this category">
              {(["manual", "generate"] as const).map(mode => (
                <button key={mode} type="button" aria-pressed={categoryMode === mode} disabled={busy} onClick={() => setCategoryMode(mode)}
                  className={cn("flex min-h-10 flex-1 items-center justify-center gap-2 rounded-full px-3 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold",
                    categoryMode === mode ? "bg-surface-bright text-gold" : "text-on-surface-variant hover:text-white")}>
                  {mode === "manual" ? <Pencil aria-hidden="true" className="h-4 w-4" /> : <Sparkles aria-hidden="true" className="h-4 w-4" />}
                  {mode === "manual" ? "Write my own" : "Generate clues"}
                </button>
              ))}
            </div>
            <div>
              <label htmlFor="category-name" className="mb-2 block text-sm font-semibold text-on-surface">Category name</label>
              <Input id="category-name" name="categoryName" autoComplete="off" required value={newCatName}
                onChange={event => setNewCatName(event.target.value)} maxLength={MAX_CATEGORY_NAME} disabled={busy}
                placeholder="e.g. Katseye, Famous Quotes…" className="h-12 rounded-xl" />
            </div>
            <div>
              <label htmlFor="category-hint" className="mb-2 block text-sm font-semibold text-on-surface">
                Private hint <span className="font-normal text-on-surface-variant">(optional)</span>
              </label>
              <Input id="category-hint" name="categoryHint" autoComplete="off" value={newCatHint}
                onChange={event => setNewCatHint(event.target.value)} maxLength={MAX_CATEGORY_HINT} disabled={busy}
                aria-describedby="private-hint-help" placeholder="e.g. The girl group, not cat facts…" className="h-12 rounded-xl" />
              <p id="private-hint-help" className="mt-2 text-xs text-on-surface-variant">Helps generated clues stay on topic. Players won’t see it.</p>
            </div>
            {categoryMode === "generate" && <DifficultyToggle value={difficulty} onChange={setDifficulty} disabled={busy} className={EDITOR_DIFFICULTY_CLASS} />}
            {categoryError && <p role="alert" className="text-sm text-red-300">{categoryError}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} className="rounded-full" onClick={() => setCategoryOpen(false)}>Cancel</Button>
              <Button type="submit" variant="gold" disabled={busy || !newCatName.trim()} className="rounded-full">
                {saving ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : categoryMode === "manual" ? <Plus aria-hidden="true" className="h-4 w-4" /> : <Sparkles aria-hidden="true" className="h-4 w-4" />}
                {saving ? "Adding…" : categoryMode === "manual" ? "Add category" : "Generate category"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editingCategory} onOpenChange={open => { if (!open && !saving) setEditingCategory(null); }}>
        <DialogContent className={EDITOR_DIALOG_CLASS} onCloseAutoFocus={restoreDialogFocus}>
          <DialogHeader>
            <DialogTitle className="pr-6 text-2xl font-black text-gold break-words">{settingsCategory?.name}</DialogTitle>
            <DialogDescription>A private hint helps generated clues stay on topic.</DialogDescription>
          </DialogHeader>
          <form onSubmit={saveHint} className="space-y-4">
            <div>
              <label htmlFor="edit-category-hint" className="mb-2 block text-sm font-semibold text-on-surface">Private hint (optional)</label>
              <textarea id="edit-category-hint" name="categoryHint" autoComplete="off" value={hintForm} maxLength={MAX_CATEGORY_HINT} disabled={saving}
                onChange={event => setHintForm(event.target.value)} rows={3} placeholder="e.g. Disney Channel shows from the 2000s…"
                aria-describedby="edit-hint-help"
                className="w-full resize-y rounded-xl border border-white/20 bg-navy-2 px-3 py-3 text-sm text-white placeholder:text-on-surface-variant/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold" />
              <p id="edit-hint-help" className="mt-1 text-xs text-on-surface-variant">Never shown to players.</p>
            </div>
            {categoryError && <p role="alert" className="text-sm text-red-300">{categoryError}</p>}
            <DialogFooter className="flex-wrap justify-between border-t border-outline-variant/30 pt-4">
              <Button type="button" variant="ghost" disabled={saving} className="rounded-full text-red-300 hover:bg-red-500/10 hover:text-red-200"
                onClick={() => { if (settingsCategory) void deleteCategory(settingsCategory.slug); }}>
                <Trash2 aria-hidden="true" className="h-4 w-4" /> Delete category
              </Button>
              <Button type="submit" variant="gold" disabled={saving} className="rounded-full">
                {saving ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}
                {saving ? "Saving…" : "Save hint"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!generationTarget} onOpenChange={open => { if (!open) setGenerationTarget(null); }}>
        <DialogContent className={EDITOR_DIALOG_CLASS} onCloseAutoFocus={restoreDialogFocus}>
          <DialogHeader>
            <DialogTitle className="pr-6 text-2xl font-black text-gold">{generationTitle}</DialogTitle>
            <DialogDescription>
              {generationTarget === "board" ? "Start with 5 categories and 25 clues. You can edit anything afterward."
                : generationTarget === "surprise" ? "We’ll choose a topic and fill it with 5 clues."
                : <>Add clues to the empty slots in <strong>{fillingCategory?.name}</strong>. Your existing clues stay unchanged.</>}
            </DialogDescription>
          </DialogHeader>
          <DifficultyToggle value={difficulty} onChange={setDifficulty} className={EDITOR_DIFFICULTY_CLASS} />
          <DialogFooter>
            <Button type="button" variant="ghost" className="rounded-full" onClick={() => setGenerationTarget(null)}>Cancel</Button>
            <Button type="button" variant="gold" className="rounded-full" disabled={busy}
              onClick={() => {
                if (generationTarget === "board") void generateBoard();
                else if (generationTarget === "surprise") void generateCategory();
                else if (generationTarget) void generateCategory({ slug: generationTarget.slug });
              }}>
              <Sparkles aria-hidden="true" className="h-4 w-4" />
              {generationTarget === "board" ? "Generate board" : generationTarget === "surprise" ? "Generate category" : "Fill blanks"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!editingQ}
        onOpenChange={(o) => {
          if (!o && !saving) setEditingQ(null);
        }}
      >
        <DialogContent className={cn(EDITOR_DIALOG_CLASS, "max-w-xl")} onCloseAutoFocus={restoreDialogFocus}>
          <DialogHeader>
            <DialogTitle className="text-2xl font-black text-gold">{editingQuestion ? "Edit" : "Write"} ${editingQ?.value} clue</DialogTitle>
            <DialogDescription className="break-words">{editingCat?.name}</DialogDescription>
          </DialogHeader>
          <form onSubmit={saveQuestion} className="flex flex-col gap-4 mt-1">
            <div>
              <label htmlFor="question-clue" className="mb-2 block text-sm font-semibold text-on-surface">Clue</label>
              <textarea
                id="question-clue"
                name="clue"
                autoComplete="off"
                disabled={saving}
                value={qForm.clue}
                onChange={(e) =>
                  setQForm((f) => ({ ...f, clue: e.target.value }))
                }
                rows={3}
                className="w-full resize-y rounded-xl border border-white/20 bg-navy-2 px-3 py-3 text-sm text-white placeholder:text-on-surface-variant/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold"
                placeholder="e.g. This U.S. state is known as the Sunshine State…"
              />
            </div>
            <div>
              <label htmlFor="question-answer" className="mb-2 block text-sm font-semibold text-on-surface">Answer</label>
              <Input
                id="question-answer"
                name="answer"
                autoComplete="off"
                disabled={saving}
                value={qForm.answer}
                onChange={(e) =>
                  setQForm((f) => ({ ...f, answer: e.target.value }))
                }
                placeholder="e.g. Florida…"
                className="h-12 rounded-xl"
              />
            </div>
            {editingOrigin && (
              <details className="text-xs text-on-surface-variant">
                <summary className="w-fit cursor-pointer rounded-sm hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-secondary">Source &amp; reporting</summary>
                <div className="mt-2 flex flex-wrap items-center gap-2 leading-relaxed">
                {editingOrigin.generated ? (
                  <span>
                    Reference:{" "}
                    <a href={editingOrigin.generated.sourceUrl} target="_blank" rel="noreferrer" className="underline hover:text-white">
                      {editingOrigin.generated.sourceTitle}
                    </a>
                    .
                  </span>
                ) : (
                  <>
                    <span>From the question bank.</span>
                    <button
                      type="button"
                      disabled={reportState !== "idle"}
                      onClick={() => void reportQuestion(editingOrigin.questionId)}
                      className="underline hover:text-white disabled:no-underline disabled:opacity-60"
                    >
                      {reportState === "sent" ? "Reported — thanks" : reportState === "sending" ? "Reporting…" : "Report a problem"}
                    </button>
                  </>
                )}
                </div>
              </details>
            )}
            {saveError && <p role="alert" className="text-sm text-red-400">{saveError}</p>}
            <DialogFooter className="flex-wrap gap-2 sm:justify-between">
              {editingQuestion ? (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={saving}
                  className="rounded-full text-red-300 hover:bg-red-500/10 hover:text-red-200 sm:mr-auto"
                  onClick={() => void deleteQuestion()}
                >
                  <Trash2 aria-hidden="true" className="h-4 w-4" /> Delete clue
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                className="rounded-full"
                onClick={() => setEditingQ(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="gold"
                className="rounded-full"
                disabled={saving || !qForm.clue.trim() || !qForm.answer.trim()}
              >
                {saving ? (
                  <><Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> Saving…</>
                ) : (
                  "Save Question"
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
