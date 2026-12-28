/**
 * What a pasted web link is called: the pull request's or issue's own title where this machine is
 * signed in to read it, else the title of the public page.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { defaultTreeAdapter as tree, parse, type DefaultTreeAdapterTypes } from "parse5";
import { parse as parseHost } from "tldts";

import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";

const MAX_TITLE_CHARS = 120;
/** Some sites, YouTube among them, put the title after half a megabyte of scripts. */
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const LOOKUP_TIMEOUT = "5 seconds";
// Wikipedia and GitHub turn away a request that names no client.
const PAGE_HEADERS = {
  accept: "text/html",
  "user-agent": "Mozilla/5.0 (compatible; LinkTitle/1.0)",
};

const siteHost = (url: URL) => url.host.replace(/^www\./, "");
const pagePath = (url: URL) => url.pathname.replace(/\/+$/, "");

/**
 * Follows a redirect only to the same page: the `www.` name, a trailing slash, a locale prefix.
 * One that leaves the page, such as to a sign-in form, would name something else.
 */
const samePage = (from: URL, to: URL) =>
  to.protocol === "https:" &&
  siteHost(to) === siteHost(from) &&
  pagePath(to).endsWith(pagePath(from));

/** The client refuses a name that leads to a private address; a bare address skips that check. */
const publicPage = (url: URL) =>
  url.protocol === "https:" && !url.username && !url.password && !parseHost(url.hostname).isIp;

function documentTitle(html: string): string | null {
  const text = (node: DefaultTreeAdapterTypes.Element) =>
    node.childNodes.map((child) => (tree.isTextNode(child) ? child.value : "")).join("");
  const find = (node: DefaultTreeAdapterTypes.ParentNode): string | null => {
    for (const child of node.childNodes) {
      if (!tree.isElementNode(child)) continue;
      // An SVG's title names the picture.
      if (child.tagName === "svg") continue;
      const title = child.tagName === "title" ? text(child) : find(child);
      if (title !== null) return title;
    }
    return null;
  };
  return find(parse(html));
}

function cleanTitle(title: string): string | null {
  const line = title.replace(/\s+/g, " ").trim();
  const characters = Array.from(line);
  if (line === "" || line.includes("\uFFFD") || /^https?:\/\/\S+$/i.test(line)) return null;
  return characters.length <= MAX_TITLE_CHARS
    ? line
    : `${characters
        .slice(0, MAX_TITLE_CHARS - 1)
        .join("")
        .trimEnd()}…`;
}

/** Each source may have nothing to say, down to a host whose driver does not load. */
const optional = <E>(title: Effect.Effect<string | null, E>) =>
  title.pipe(
    Effect.map((found) => (found === null ? null : cleanTitle(found))),
    Effect.catchCause(() => Effect.succeed(null)),
  );

export class LinkTitles extends Context.Service<
  LinkTitles,
  {
    /** Null when nothing readable names the link; a failed lookup is not an error to report. */
    readonly titleFor: (url: string) => Effect.Effect<string | null>;
  }
>()("t3/linkTitle/LinkTitles") {}

const make = Effect.gen(function* () {
  const { cwd } = yield* ServerConfig.ServerConfig;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const issues = yield* IssueService.IssueService;
  const http = yield* HttpClient.HttpClient;

  const changeRequestTitle = Effect.fn("LinkTitles.changeRequestTitle")(function* (url: URL) {
    const lookup = yield* providers.resolveLink({ cwd, url });
    return lookup === undefined ? null : (yield* lookup).title;
  });

  const issueTitle = Effect.fn("LinkTitles.issueTitle")(function* (url: URL) {
    const { issue, ...ref } = yield* issues.resolveUrl(url.href);
    return (issue ?? (yield* issues.detail(ref))).title;
  });

  const pageTitle = Effect.fn("LinkTitles.pageTitle")(function* (link: URL) {
    if (!publicPage(link)) return null;
    let url = link;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = yield* http.get(url, { headers: PAGE_HEADERS });
      const location = response.headers.location;
      const isPage =
        response.status === 200 &&
        (response.headers["content-type"] ?? "").toLowerCase().startsWith("text/html");
      let size = 0;
      // Read even when unused, to nothing, so the connection closes.
      const bytes = yield* response.stream.pipe(
        Stream.takeWhile(() => isPage && size < MAX_PAGE_BYTES),
        Stream.tap((chunk) => Effect.sync(() => (size += chunk.byteLength))),
        Stream.decodeText(),
        Stream.mkString,
      );
      if (isPage) {
        const title = documentTitle(bytes);
        // An app that renders in the browser serves every page under its own name.
        const site = parseHost(url.hostname).domainWithoutSuffix;
        return title === null || (pagePath(url) !== "" && title.trim().toLowerCase() === site)
          ? null
          : title;
      }
      if (response.status < 300 || response.status >= 400 || location === undefined) return null;
      if (!URL.canParse(location, url.href)) return null;
      const next = new URL(location, url.href);
      if (!samePage(link, next)) return null;
      url = next;
    }
    return null;
  });

  const titleFor = Effect.fn("LinkTitles.titleFor")(
    function* (value: string) {
      if (!URL.canParse(value)) return null;
      const url = new URL(value);
      for (const read of [
        optional(changeRequestTitle(url)),
        optional(issueTitle(url)),
        optional(pageTitle(url)),
      ]) {
        const title = yield* read;
        if (title !== null) return title;
      }
      return null;
    },
    Effect.timeoutOrElse({ duration: LOOKUP_TIMEOUT, orElse: () => Effect.succeed(null) }),
    // A link can carry a secret, so it stays out of traces.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );

  return LinkTitles.of({ titleFor });
});

// The webhook client connects only to public addresses and leaves redirects to the caller.
export const layer = Layer.effect(LinkTitles, make).pipe(
  Layer.provide(McpWebhookTransport.make([]).layerClient),
);
