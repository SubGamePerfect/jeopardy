export const USER_AGENT = 'JeopardyPartyGame/1.0 (https://jeopardy.allmon.digital; question generation)';

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class WikipediaUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WikipediaUnavailableError';
  }
}

export interface PageSummary {
  title: string;
  description: string;
  /** Views over the last 30 days; a rough "would a player know this" signal. */
  views: number;
  url: string;
}

export interface ArticleSection {
  page: string;
  url: string;
  heading: string;
  text: string;
}

const SKIPPED_SECTIONS = /^(references|external links|see also|notes|further reading|bibliography|sources|citations|footnotes|explanatory notes)$/i;

export class Wikipedia {
  constructor(private readonly fetcher: Fetch, private readonly timeoutMs = 4000) {}

  private async call(params: Record<string, string>): Promise<{ query?: Record<string, unknown> }> {
    const url = `https://en.wikipedia.org/w/api.php?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`;
    let response;
    try {
      response = await this.fetcher(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new WikipediaUnavailableError(error instanceof Error ? error.message : 'Wikipedia request failed');
    }
    if (!response.ok) throw new WikipediaUnavailableError(`Wikipedia request failed with ${response.status}`);
    return response.json() as Promise<{ query?: Record<string, unknown> }>;
  }

  /** Top search results in rank order, with short descriptions and recent pageviews. */
  async search(query: string, limit = 8): Promise<PageSummary[]> {
    const data = await this.call({
      action: 'query', generator: 'search', gsrsearch: query.slice(0, 200), gsrlimit: String(limit), gsrnamespace: '0',
      prop: 'description|pageviews|info', inprop: 'url', pvipdays: '30',
    });
    const pages = (data.query?.pages ?? []) as Record<string, unknown>[];
    return pages
      .filter(page => typeof page.title === 'string' && typeof page.fullurl === 'string')
      .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
      .map(page => ({
        title: page.title as string,
        description: typeof page.description === 'string' ? page.description : '',
        views: sumViews(page.pageviews),
        url: page.fullurl as string,
      }));
  }

  /** Plain-text article split into its sections, skipping reference-style sections. */
  async sections(title: string): Promise<ArticleSection[]> {
    const data = await this.call({
      action: 'query', prop: 'extracts|info', inprop: 'url', explaintext: '1', exsectionformat: 'wiki', redirects: '1',
      titles: title.slice(0, 250),
    });
    const page = ((data.query?.pages ?? []) as Record<string, unknown>[])[0];
    if (!page || typeof page.extract !== 'string' || typeof page.fullurl !== 'string' ||
        !page.fullurl.startsWith('https://en.wikipedia.org/')) return [];
    const pageTitle = String(page.title);
    const url = page.fullurl;
    const sections: ArticleSection[] = [];
    let heading = 'Introduction';
    let lines: string[] = [];
    let skipping = false;
    let skipLevel = 0;
    const flush = () => {
      const text = lines.join('\n').replace(/\n{2,}/g, '\n').trim();
      if (!skipping && text.length >= 80) sections.push({ page: pageTitle, url, heading, text });
      lines = [];
    };
    for (const line of page.extract.split('\n')) {
      const match = /^(={2,6})\s*(.+?)\s*\1\s*$/.exec(line);
      if (!match) {
        lines.push(line);
        continue;
      }
      flush();
      const level = match[1].length;
      if (skipping && level > skipLevel) continue;
      heading = match[2];
      skipping = SKIPPED_SECTIONS.test(heading);
      skipLevel = level;
    }
    flush();
    return sections;
  }

  /** 30-day pageviews for each title that resolves to an article (redirects followed). */
  async views(titles: readonly string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const unique = [...new Set(titles.map(title => title.trim()).filter(title => title && title.length <= 250))];
    for (let offset = 0; offset < unique.length; offset += 50) {
      const batch = unique.slice(offset, offset + 50);
      const data = await this.call({ action: 'query', prop: 'pageviews', pvipdays: '30', redirects: '1', titles: batch.join('|') });
      const query = data.query ?? {};
      const resolved = new Map<string, string>();
      for (const list of [query.normalized, query.redirects]) {
        for (const row of (Array.isArray(list) ? list : []) as { from?: unknown; to?: unknown }[]) {
          if (typeof row.from === 'string' && typeof row.to === 'string') resolved.set(row.from, row.to);
        }
      }
      const views = new Map<string, number>();
      for (const page of (query.pages ?? []) as Record<string, unknown>[]) {
        if (typeof page.title === 'string' && !page.missing) views.set(page.title, sumViews(page.pageviews));
      }
      for (const title of batch) {
        let target = title;
        for (let hop = 0; hop < 3 && resolved.has(target); hop++) target = resolved.get(target)!;
        const count = views.get(target);
        if (count !== undefined) result.set(title, count);
      }
    }
    return result;
  }
}

function sumViews(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  return Object.values(value).reduce<number>((sum, count) => sum + (typeof count === 'number' ? count : 0), 0);
}
