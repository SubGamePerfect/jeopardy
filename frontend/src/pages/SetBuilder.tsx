import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiError, apiFetch } from "../api";
import { Button } from "@/components/ui/button";
import { DifficultyToggle, type Difficulty } from "@/components/DifficultyToggle";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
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

export default function SetBuilder() {
  const { setId } = useParams<{ setId: string }>();
  const navigate = useNavigate();
  const [gameSet, setGameSet] = useState<GameSet | null>(null);
  const [editingQ, setEditingQ] = useState<{
    catSlug: string;
    value: number;
  } | null>(null);
  const [qForm, setQForm] = useState({ clue: "", answer: "" });
  const [saveError, setSaveError] = useState("");
  const [newCatName, setNewCatName] = useState("");
  const [newCatHint, setNewCatHint] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generationMessage, setGenerationMessage] = useState("");
  /** Where the latest generation was started, so its status and errors appear next to that control. */
  const [messageAnchor, setMessageAnchor] = useState<"board" | "panel">("board");
  const [messageIsError, setMessageIsError] = useState(false);
  const [difficulty, setDifficulty] = useState<Difficulty>("party");
  const panelStatusRef = useRef<HTMLDivElement>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [reportState, setReportState] = useState<"idle" | "sending" | "sent">("idle");
  const catInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    apiFetch<GameSet>(`/sets/${setId}`)
      .then(setGameSet)
      .finally(() => setLoading(false));
  }, [setId]);

  async function addCategory(e: React.FormEvent) {
    e.preventDefault();
    if (!newCatName.trim() || generating || saving || editingQ) return;
    const slug = slugify(newCatName);
    const hint = newCatHint.trim();
    const cat: Category = { name: newCatName.trim(), slug, ...(hint ? { hint } : {}), questions: [] };
    setSaving(true);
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
      catInputRef.current?.focus();
    } catch (error) {
      setGenerationMessage(error instanceof Error ? error.message : "Could not add the category.");
    } finally {
      setSaving(false);
    }
  }

  async function deleteCategory(slug: string) {
    if (generating || saving || editingQ) return;
    if (!confirm("Delete this category and all its questions?")) return;
    setSaving(true);
    try {
      await apiFetch(`/sets/${setId}/categories/${slug}`, { method: "DELETE" });
      setGameSet((prev) =>
        prev ? { ...prev, categories: prev.categories.filter((c) => c.slug !== slug) } : prev,
      );
    } catch (error) {
      setGenerationMessage(error instanceof Error ? error.message : "Could not delete the category.");
    } finally {
      setSaving(false);
    }
  }

  function showMessage(message: string, anchor: "board" | "panel", isError: boolean) {
    setGenerationMessage(message);
    setMessageAnchor(anchor);
    setMessageIsError(isError);
    if (anchor === "panel" && message) {
      requestAnimationFrame(() => panelStatusRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
    }
  }

  async function editHint(cat: Category) {
    if (generating || saving || editingQ) return;
    const input = window.prompt(
      `What should "${cat.name}" be about? This steers generation and is never shown to players.`, cat.hint ?? "",
    );
    if (input === null) return;
    const hint = input.replace(/\s+/g, " ").trim().slice(0, MAX_CATEGORY_HINT);
    const updated: Category = { name: cat.name, slug: cat.slug, ...(hint ? { hint } : {}), questions: cat.questions };
    setSaving(true);
    try {
      const saved = await apiFetch<Category>(`/sets/${setId}/categories/${cat.slug}`, {
        method: "PUT",
        body: JSON.stringify({ ...updated, expectedCategory: cat }),
      });
      setGameSet((prev) => prev ? { ...prev, categories: prev.categories.map((c) => c.slug === cat.slug ? saved : c) } : prev);
    } catch (error) {
      showMessage(error instanceof Error ? error.message : "Could not save the hint.", "board", true);
    } finally {
      setSaving(false);
    }
  }

  async function generateCategory(options: { slug?: string; name?: string; hint?: string } = {}) {
    const { slug, name, hint } = options;
    const anchor = slug ? "board" : "panel";
    setGenerating(true);
    showMessage("", anchor, false);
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
      const interpreted = result.interpretation ? `Interpreted as: ${result.interpretation} ` : "";
      const missing = result.missingValues?.length
        ? `No good questions were found for ${result.missingValues.map((value) => `$${value}`).join(", ")}; add those yourself. ` : "";
      const written = result.generatedCount
        ? `${result.generatedCount} ${result.generatedCount === 1 ? "clue was" : "clues were"} written by AI from Wikipedia; check them before playing. ` : "";
      const repeated = result.repeatedParticipantHistory ? "Some questions were previously used. " : "";
      showMessage(`${interpreted}${missing}${written}${repeated}Generated questions are editable.`, anchor, false);
    } catch (error) {
      const offered = error instanceof ApiError && Array.isArray(error.body.suggestions)
        ? error.body.suggestions.filter((item): item is string => typeof item === "string") : [];
      setSuggestions(offered);
      showMessage(`${error instanceof Error ? error.message : "Could not generate questions."}${offered.length ? " Try one of these instead:" : ""}`, anchor, true);
    } finally {
      setGenerating(false);
    }
  }

  async function generateBoard() {
    setGenerating(true);
    showMessage("", "panel", false);
    try {
      const result = await apiFetch<unknown>(
        `/sets/${setId}/generate-board`, { method: "POST", body: JSON.stringify({ difficulty }) },
      );
      if (!isGeneratedBoard(result)) {
        throw new Error("The generated board response was invalid. Refresh the set to check whether it was saved.");
      }
      setGameSet((prev) => prev ? { ...prev, categories: result.categories } : prev);
      showMessage(`${result.repeatedParticipantHistory ? "Some questions were previously used. " : ""}Generated questions are editable.`, "board", false);
    } catch (error) {
      showMessage(error instanceof Error ? error.message : "Could not generate the board.", "panel", true);
    } finally {
      setGenerating(false);
    }
  }

  function openQuestionEditor(catSlug: string, value: number) {
    if (generating || saving) return;
    const cat = gameSet?.categories.find((c) => c.slug === catSlug);
    const existing = cat?.questions.find((q) => q.value === value);
    setSaveError("");
    setReportState("idle");
    setQForm({ clue: existing?.clue ?? "", answer: existing?.answer ?? "" });
    setEditingQ({ catSlug, value });
  }

  async function saveQuestion(e: React.FormEvent) {
    e.preventDefault();
    if (!editingQ || !gameSet) return;
    setSaving(true);
    const cat = gameSet.categories.find((c) => c.slug === editingQ.catSlug)!;
    const newQuestions: Question[] = [
      ...cat.questions.filter((q) => q.value !== editingQ.value),
      {
        value: editingQ.value as Question["value"],
        clue: qForm.clue,
        answer: qForm.answer,
      },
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
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save the question.");
    } finally {
      setSaving(false);
    }
  }

  const editingCatName = editingQ
    ? gameSet?.categories.find((c) => c.slug === editingQ.catSlug)?.name
    : null;
  const editingOrigin = editingQ
    ? gameSet?.categories.find((c) => c.slug === editingQ.catSlug)?.questions
      .find((q) => q.value === editingQ.value)?.bankOrigin
    : undefined;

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

  const totalQuestions =
    gameSet?.categories.reduce((sum, c) => sum + c.questions.length, 0) ?? 0;
  const totalPossible = (gameSet?.categories.length ?? 0) * VALUES.length;
  const progressPct =
    totalPossible > 0 ? Math.round((totalQuestions / totalPossible) * 100) : 0;

  const isComplete =
    (gameSet?.categories.length ?? 0) > 0 &&
    totalQuestions === totalPossible &&
    (gameSet?.categories ?? []).every((cat) =>
      VALUES.every((val) => {
        const q = cat.questions.find((q) => q.value === val);
        return q && q.clue.trim() && q.answer.trim();
      }),
    );

  function renderGenerationStatus() {
    return (
      <>
        {generating && (
          <p role="status" className="mb-4 text-sm text-on-surface-variant flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Finding questions that fit… this can take up to 25 seconds.
          </p>
        )}
        {generationMessage && (
          <p
            role={messageIsError ? "alert" : "status"}
            className={messageIsError
              ? "mb-4 rounded-xl border border-red-500/30 bg-red-900/20 text-red-300 px-4 py-3 text-sm"
              : "mb-4 text-sm text-on-surface-variant"}
          >
            {generationMessage}
          </p>
        )}
        {suggestions.length > 0 && !generating && (
          <div className="mb-4 flex flex-wrap gap-2">
            {suggestions.map((suggestion) => (
              <Button
                key={suggestion}
                type="button"
                size="sm"
                variant="outline"
                disabled={saving || !!editingQ || !!gameSet?.categories.some((cat) => cat.name.toLowerCase() === suggestion.toLowerCase())}
                onClick={() => void generateCategory({ name: suggestion })}
              >
                {suggestion}
              </Button>
            ))}
          </div>
        )}
      </>
    );
  }

  if (loading || !gameSet) {
    return (
      <div className="flex items-center justify-center h-64 text-white/40">
        <Loader2 className="w-8 h-8 animate-spin" />
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto px-4 py-8">
      {/* Header */}
      <div className="flex items-center gap-4 mb-6 flex-wrap">
        <Link to="/sets">
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 text-on-surface-variant hover:text-white"
          >
            <ChevronLeft className="w-4 h-4" /> My Sets
          </Button>
        </Link>
        <div className="flex-1 min-w-0">
          <h1 className="font-display text-2xl font-bold text-white truncate">
            {gameSet.title}
          </h1>
          <p className="text-xs text-on-surface-variant mt-0.5">
            {gameSet.categories.length}{" "}
            {gameSet.categories.length === 1 ? "category" : "categories"} ·{" "}
            {totalQuestions}/{totalPossible} questions filled
          </p>
        </div>
        <Button
          variant="gold"
          size="lg"
          disabled={generating || saving}
          title="Changes save automatically. Host or Host for me from My Sets."
          onClick={() => navigate("/sets")}
        >
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          Save &amp; return to My Sets
        </Button>
      </div>

      {/* Progress bar */}
      {totalPossible > 0 && (
        <div className="mb-6">
          <div className="h-1.5 rounded-full bg-outline-variant/20 overflow-hidden">
            <div
              className={cn(
                "h-full rounded-full transition-all duration-500",
                isComplete
                  ? "bg-linear-to-r from-emerald-500 to-emerald-400"
                  : "bg-linear-to-r from-secondary/60 to-secondary",
              )}
              style={{ width: `${progressPct}%` }}
            />
          </div>
          {isComplete ? (
            <p className="text-xs text-emerald-400 font-display font-bold mt-1.5 flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5" /> All questions complete —
              ready to host!
            </p>
          ) : (
            <p className="text-xs text-on-surface-variant mt-1.5">
              {progressPct}% complete · {totalPossible - totalQuestions}{" "}
              question{totalPossible - totalQuestions !== 1 ? "s" : ""}{" "}
              remaining
            </p>
          )}
        </div>
      )}

      {/* Board */}
      {messageAnchor === "board" && renderGenerationStatus()}
      {gameSet.categories.length > 0 ? (
        <div className="overflow-x-auto mb-6 rounded-xl border border-outline-variant/20 shadow-[0_8px_40px_rgba(0,0,0,0.5)]">
          <table
            className="w-full border-collapse"
            style={{
              minWidth: `${Math.max(gameSet.categories.length * 150, 400)}px`,
            }}
          >
            <thead>
              <tr>
                {gameSet.categories.map((cat) => (
                  <th
                    key={cat.slug}
                    className="group/header relative bg-board border-b-2 border-black/40 px-5 pt-4 pb-3 text-center align-top"
                  >
                    <button
                      disabled={generating || saving || !!editingQ}
                      onClick={() => deleteCategory(cat.slug)}
                      className="absolute top-1.5 right-1.5 opacity-0 group-hover/header:opacity-100 focus-visible:opacity-100 text-white/30 hover:text-red-400 transition-all"
                      title="Delete category"
                      aria-label={`Delete ${cat.name}`}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                    <div className="min-h-[3rem] flex items-center justify-center">
                      <span className="font-display font-bold text-xs text-white uppercase tracking-widest leading-tight break-words">
                        {cat.name}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={generating || saving || !!editingQ}
                      onClick={() => void editHint(cat)}
                      title="Describe what this category is about to steer generation. Players never see it."
                      className="block mx-auto max-w-full text-[11px] italic text-white/45 hover:text-white/80 disabled:opacity-40 line-clamp-2 break-words"
                    >
                      {cat.hint ? `Hint: ${cat.hint}` : "+ Add hint"}
                    </button>
                    <button
                      type="button"
                      disabled={generating || saving || !!editingQ || !VALUES.some((value) => {
                        const question = cat.questions.find((item) => item.value === value);
                        return !question || (!question.clue.trim() && !question.answer.trim());
                      })}
                      onClick={() => void generateCategory({ slug: cat.slug })}
                      className="mt-2 text-xs text-secondary hover:text-white disabled:opacity-40"
                    >
                      Fill empty clues
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {VALUES.map((val) => (
                <tr key={val}>
                  {gameSet.categories.map((cat) => {
                    const q = cat.questions.find((q) => q.value === val);
                    return (
                      <td
                        key={cat.slug}
                        onClick={() => openQuestionEditor(cat.slug, val)}
                        className={cn(
                          "border border-black/40 text-center cursor-pointer transition-all duration-150 h-[4.5rem] group/cell",
                          q
                            ? "bg-board hover:bg-board-hover"
                            : "bg-navy-3 hover:bg-navy-2",
                        )}
                      >
                        {q ? (
                          <div className="flex flex-col items-center justify-center gap-0.5">
                            <span className="font-display font-bold text-2xl text-gold">
                              ${val}
                            </span>
                            <CheckCircle2 className="w-3 h-3 text-gold/50" />
                          </div>
                        ) : (
                          <div className="flex flex-col items-center justify-center gap-0.5">
                            <span className="font-display text-gold/30 text-xl font-bold group-hover/cell:text-gold/60 transition-colors">
                              ${val}
                            </span>
                            <div className="flex items-center gap-1 opacity-0 group-hover/cell:opacity-100 transition-opacity">
                              <Pencil className="w-2.5 h-2.5 text-secondary/60" />
                              <span className="text-[10px] text-secondary/60 font-display uppercase tracking-wider">
                                Add
                              </span>
                            </div>
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="rounded-2xl border border-outline-variant/20 bg-navy-2 p-12 text-center mb-6">
          <div className="w-12 h-12 rounded-2xl bg-surface-2 border border-outline-variant/20 flex items-center justify-center mx-auto mb-4">
            <Plus className="w-6 h-6 text-outline" />
          </div>
          <p className="text-white font-display font-bold">No categories yet</p>
          <p className="text-on-surface-variant text-sm mt-1">
            Add your first category below to start building the board.
          </p>
        </div>
      )}

      {/* Add Category */}
      <div className="rounded-2xl border border-outline-variant/20 bg-navy-2 p-5">
        <p className="text-xs font-display font-bold uppercase tracking-widest text-on-surface-variant mb-3">
          Add Category
        </p>
        <form onSubmit={addCategory} className="flex flex-wrap gap-2">
          <Input
            ref={catInputRef}
            value={newCatName}
            disabled={generating || saving || !!editingQ}
            onChange={(e) => setNewCatName(e.target.value)}
            maxLength={MAX_CATEGORY_NAME}
            aria-describedby="category-name-help"
            placeholder="e.g. Katseye, Famous Quotes, 2010s Music…"
            className="flex-1 min-w-[12rem]"
          />
          <Input
            value={newCatHint}
            disabled={generating || saving || !!editingQ}
            onChange={(e) => setNewCatHint(e.target.value)}
            maxLength={MAX_CATEGORY_HINT}
            aria-label="Category hint (optional)"
            aria-describedby="category-name-help"
            placeholder="Optional hint, e.g. K-pop girl group"
            className="flex-1 min-w-[12rem]"
          />
          <Button type="submit" variant="board" disabled={!newCatName.trim() || generating || saving || !!editingQ}>
            <Plus className="w-4 h-4" />
            Add
          </Button>
        </form>
        <Button
          type="button"
          variant="outline"
          className="mt-3"
          disabled={generating || saving || !!editingQ}
          onClick={() => void generateCategory(newCatName.trim() ? { name: newCatName.trim(), hint: newCatHint.trim() } : {})}
          title={newCatName.trim() ? "Create this category with five generated questions" : "Pick a random category with five questions"}
        >
          {generating
            ? <><Loader2 className="w-4 h-4 animate-spin" /> Generating…</>
            : newCatName.trim() ? `Generate “${newCatName.trim()}”` : "Surprise me with a category"}
        </Button>
        {gameSet.categories.length === 0 && <Button
          type="button"
          variant="outline"
          className="mt-3 ml-2"
          disabled={generating || saving || !!editingQ}
          onClick={() => void generateBoard()}
        >
          Generate a 5-category game
        </Button>}
        <p id="category-name-help" className="text-xs text-on-surface-variant/50 mt-2">
          The hint steers generation and is never shown to players, like “give the definition, answer is the term” for Urban Dictionary Terms.
          {newCatName.length > MAX_CATEGORY_NAME - 15 && ` ${newCatName.length}/${MAX_CATEGORY_NAME} characters.`}
        </p>
        <DifficultyToggle value={difficulty} onChange={setDifficulty} disabled={generating} className="mt-4 pt-4 border-t border-white/8" />
        <div ref={panelStatusRef} className="mt-3 empty:hidden">
          {messageAnchor === "panel" && renderGenerationStatus()}
        </div>
        {gameSet.categories.length > 0 && (
          <p className="text-xs text-on-surface-variant/50 mt-2">
            {gameSet.categories.length}/6 categories · Standard Jeopardy uses 6
            categories
          </p>
        )}
      </div>

      {/* Question Editor Modal */}
      <Dialog
        open={!!editingQ}
        onOpenChange={(o) => {
          if (!o) setEditingQ(null);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span className="text-on-surface-variant font-normal">
                {editingCatName}
              </span>
              <span className="text-gold font-display font-black">
                ${editingQ?.value}
              </span>
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={saveQuestion} className="flex flex-col gap-4 mt-1">
            <div>
              <label className="block text-xs font-display font-bold uppercase tracking-widest text-on-surface-variant mb-2">
                Clue{" "}
                <span className="normal-case tracking-normal font-sans font-normal text-on-surface-variant/50">
                  (what players see on screen)
                </span>
              </label>
              <textarea
                value={qForm.clue}
                onChange={(e) =>
                  setQForm((f) => ({ ...f, clue: e.target.value }))
                }
                rows={3}
                className="w-full rounded-lg border border-outline-variant/40 bg-navy-3 px-3 py-2.5 text-sm text-white placeholder:text-on-surface-variant/40 focus:outline-none focus:ring-2 focus:ring-gold/50 focus:border-gold/60 transition-colors resize-none"
                placeholder="This U.S. state is known as the Sunshine State."
                autoFocus
              />
            </div>
            <div>
              <label className="block text-xs font-display font-bold uppercase tracking-widest text-on-surface-variant mb-2">
                Answer{" "}
                <span className="normal-case tracking-normal font-sans font-normal text-on-surface-variant/50">
                  (accepted correct response)
                </span>
              </label>
              <Input
                value={qForm.answer}
                onChange={(e) =>
                  setQForm((f) => ({ ...f, answer: e.target.value }))
                }
                placeholder="What is Florida?"
              />
            </div>
            {editingOrigin && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-on-surface-variant">
                {editingOrigin.generated ? (
                  <span>
                    AI-written from Wikipedia:{" "}
                    <a href={editingOrigin.generated.sourceUrl} target="_blank" rel="noreferrer" className="underline hover:text-white">
                      {editingOrigin.generated.sourceTitle}
                    </a>
                    . Check it before playing.
                  </span>
                ) : (
                  <>
                    <span>From the question bank (AI-reviewed).</span>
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
            )}
            {saveError && <p role="alert" className="text-sm text-red-400">{saveError}</p>}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setEditingQ(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="gold"
                disabled={saving || !qForm.clue.trim() || !qForm.answer.trim()}
              >
                {saving ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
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
