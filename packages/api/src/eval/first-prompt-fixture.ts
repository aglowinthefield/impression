/**
 * An invented person with three repos, for measuring what one prompt gets
 * (first-prompt-cli.ts). `id` names a memory in the results; it is never stored.
 * Memories are listed oldest first. The bakery holds more than session start has
 * room for, so most of its memories can only arrive with a prompt.
 */
export const BAKERY = "github.com/robin/harbor-bakery";
export const TIDES = "github.com/robin/tide-charts";
export const LANTERN = "github.com/robin/lantern";

export interface FirstPromptMemory {
  id: string;
  /** The repo it is about, or for a practice the repo it was learned in. */
  repo: string;
  practice?: boolean;
  content: string;
}

export const memories: FirstPromptMemory[] = [
  {
    id: "oven-lock",
    repo: BAKERY,
    content:
      "Orders for the same oven slot are taken under a Postgres advisory lock keyed on the slot id. Two shoppers once booked the last sourdough slot at the same moment and both paid.",
  },
  {
    id: "money",
    repo: BAKERY,
    content:
      "Prices are integer øre everywhere, never floats. A rounding bug in the basket once charged 1 øre too much on every third order and took two weeks to find.",
  },
  {
    id: "stripe-webhook",
    repo: BAKERY,
    content:
      "The payment webhook must read the raw request body before any JSON parsing, or the Stripe signature check fails with a message that only says 'No signatures found'.",
  },
  {
    id: "seed",
    repo: BAKERY,
    content:
      "Fill a fresh local database with `make seed`, which makes three shops and forty orders. Without it the storefront shows an empty page that looks like a crash.",
  },
  {
    id: "timezone",
    repo: BAKERY,
    content:
      "Pickup times are stored in UTC and shown in the shop's own time zone, not the shopper's. The Bergen shop opened an hour early in the app after the clocks changed in March.",
  },
  {
    id: "icons",
    repo: BAKERY,
    content:
      "Icons come from the hand-drawn sprite in assets/icons.svg. The owner turned down an icon library because the rounded style looked like every other shop.",
  },
  {
    id: "mail",
    repo: BAKERY,
    content:
      "Order confirmation letters go out through a queue worker, not in the request. The mail provider once took 40 seconds and checkouts timed out.",
  },
  {
    id: "allergens",
    repo: BAKERY,
    content:
      "Allergens are required on every product and can't be left blank. 'None' has to be chosen by hand, because an empty field was read as nut free by a customer.",
  },
  {
    id: "images",
    repo: BAKERY,
    content:
      "Product photos are resized at upload to 400, 800 and 1600 px wide webp. Don't resize on request: the small server ran out of memory on the Easter launch.",
  },
  {
    id: "flags",
    repo: BAKERY,
    content:
      "Half-finished features hide behind the flags table and not environment variables, so the shop owner can switch them on from the back office without a release.",
  },
  {
    id: "e2e",
    repo: BAKERY,
    content:
      "The browser tests need `make fake-stripe` running in another terminal. Otherwise each one hangs for 30 seconds on the card form and then fails with a selector error.",
  },
  {
    id: "release",
    repo: BAKERY,
    content:
      "The shop goes live by tagging main with the date, such as 2026.12.03. Pushing to main alone only updates the preview site.",
  },
  {
    id: "refund",
    repo: BAKERY,
    content:
      "Refunds always go through the ledger table first and Stripe second. A refund made in the Stripe dashboard never shows in the monthly report.",
  },
  {
    id: "search",
    repo: BAKERY,
    content:
      "Product search uses Postgres trigram matching so 'surdeg' still finds 'surdeig'. Elasticsearch was tried and dropped since the catalogue has only 200 items.",
  },
  {
    id: "session-cookie",
    repo: BAKERY,
    content:
      "The basket lives in a signed cookie, so it survives a restart, but it holds at most 4 KB. Past about 60 lines the browser drops it silently and the basket looks empty.",
  },
  {
    id: "colour",
    repo: BAKERY,
    content:
      "The brand yellow #F2B705 fails contrast on white. Use it only behind dark text, and use rye brown for links and buttons.",
  },
  {
    id: "pagination",
    repo: BAKERY,
    content:
      "The order list pages by created_at and id together, not by offset. With offsets, new orders arriving during breakfast made rows repeat on page two.",
  },
  {
    id: "printer",
    repo: BAKERY,
    content:
      "The kitchen label printer takes only Latin-1 text. Names with other letters are transliterated in labels.ts, or the printer jams and prints nothing until it is restarted.",
  },
  {
    id: "holiday",
    repo: BAKERY,
    content:
      "Closed days come from the shop's calendar in the back office, not from code. Hard-coded holidays were removed after Ascension Day fell on a different date.",
  },
  {
    id: "rate",
    repo: BAKERY,
    content:
      "Login attempts are limited to 5 per phone number per hour in the reverse proxy config, not in the app, so changes to it need the infra repo.",
  },
  {
    id: "api-version",
    repo: BAKERY,
    content:
      "The till app in the shops can't be updated remotely, so endpoints under /v1 must keep every field they ever returned. Add fields, never rename or remove them.",
  },
  {
    id: "css",
    repo: BAKERY,
    content:
      "Styles are plain CSS files next to each component. Tailwind was removed because the designer edits the stylesheets directly.",
  },
  {
    id: "backup",
    repo: BAKERY,
    content:
      "Nightly dumps go to the bucket at 03:10 and a restore is rehearsed on the first Monday of each month with `make rehearse-restore`.",
  },
  {
    id: "vat",
    repo: BAKERY,
    content:
      "Food eaten in the shop is taxed at 25 percent and takeaway at 15. The rate is picked per order line from how it is served, never per product.",
  },
  {
    id: "loyalty",
    repo: BAKERY,
    content:
      "Loyalty stamps are given when an order is picked up, not when it is paid, since people collected stamps by ordering and cancelling.",
  },
  {
    id: "logs",
    repo: BAKERY,
    content:
      "Logs are JSON lines with a request id. Never log the phone number, only its last two digits, after a privacy complaint in the spring.",
  },
  {
    id: "node",
    repo: BAKERY,
    content:
      "The project is on Node 22 with pnpm. The lockfile is checked in CI, so adding a dependency with npm breaks the build.",
  },
  {
    id: "gift",
    repo: BAKERY,
    content:
      "Gift card codes leave out 0, O, 1 and I because staff read them aloud at the counter.",
  },
  {
    id: "tide-model",
    repo: TIDES,
    content:
      "Tide heights are worked out from 37 harmonic constituents in constituents.rs. Dropping the small ones looked harmless but put Bodø off by 20 cm at spring tide.",
  },
  {
    id: "tide-datum",
    repo: TIDES,
    content:
      "All heights are relative to chart datum, not mean sea level. Mixing them up moves every reading by about a metre in the north.",
  },
  {
    id: "tide-offline",
    repo: TIDES,
    content:
      "The phone app has to work without a signal, so a year of predictions per harbour ships inside it as a packed binary of about 90 KB.",
  },
  {
    id: "tide-build",
    repo: TIDES,
    content:
      "Build the core for iOS with `just ios`, which sets the deployment target. A plain cargo build links but crashes at launch on older phones.",
  },
  {
    id: "tide-map",
    repo: TIDES,
    content:
      "The map uses vector tiles from our own server. The free tile host blocked us in July when a sailing magazine linked to the app.",
  },
  {
    id: "tide-notify",
    repo: TIDES,
    content:
      "High water alerts are scheduled on the device, not pushed from the server, because boats lose signal before the alert is due.",
  },
  {
    id: "tide-fixtures",
    repo: TIDES,
    content:
      "Prediction tests compare against printed tables from the hydrographic office in tests/tables, with 3 cm of slack. Don't regenerate them from our own output.",
  },
  {
    id: "tide-units",
    repo: TIDES,
    content:
      "Knots and metres are separate types in units.rs, so a current can't be added to a height by mistake.",
  },
  {
    id: "lantern-config",
    repo: LANTERN,
    content:
      "Lantern reads its settings from lantern.toml in the working folder and then from the home folder. It never writes to either on its own.",
  },
  {
    id: "lantern-colour",
    repo: LANTERN,
    content:
      "Output drops all colour when stdout isn't a terminal or NO_COLOR is set, since people pipe lantern into other tools.",
  },
  {
    id: "lantern-release",
    repo: LANTERN,
    content:
      "Lantern releases are built by goreleaser from a signed tag. The Homebrew formula updates itself within ten minutes.",
  },
  {
    id: "p-taste",
    repo: TIDES,
    practice: true,
    content:
      "When running a /taste-test design session, use a copy of real data and never made-up rows, so the design is judged on what people actually see.",
  },
  {
    id: "p-review",
    repo: TIDES,
    practice: true,
    content:
      "When reviewing a pull request, read the tests first and say which behaviour isn't covered before commenting on style.",
  },
  {
    id: "p-dashboard",
    repo: LANTERN,
    practice: true,
    content:
      "When building a Grafana dashboard, make it on staging first and copy it to production once someone else has looked at it.",
  },
  {
    id: "p-commit",
    repo: LANTERN,
    practice: true,
    content:
      "When writing commit messages, say why the change was made in the first line and leave the how to the diff.",
  },
  {
    id: "p-migration",
    repo: TIDES,
    practice: true,
    content:
      "When writing a database migration, make it safe to run while the old version is still up: add first, backfill, and remove in a later release.",
  },
  {
    id: "p-slow-tests",
    repo: LANTERN,
    practice: true,
    content:
      "When a test suite gets slow, time each test and fix the worst three before running things in parallel, since parallel runs hid real waits before.",
  },
  {
    id: "p-incident",
    repo: TIDES,
    practice: true,
    content:
      "After an outage, write a one-page account with a timeline and no names in it, and share it the same day.",
  },
  {
    id: "p-spec",
    repo: BAKERY,
    practice: true,
    content:
      "When writing a spec, keep it to one page and put what we won't do near the top.",
  },
  {
    id: "p-deps",
    repo: LANTERN,
    practice: true,
    content:
      "Before adding a new dependency, check when it was last released and whether twenty lines of our own would do.",
  },
];

export type PromptKind = "own" | "other-repo" | "practice" | "none";

export interface FirstPromptCase {
  kind: PromptKind;
  q: string;
  /** Every memory that would help. Anything else that arrives is noise. */
  expect: string[];
  /** The repo the session's last tool calls were in, when not the bakery it started in. */
  worksIn?: string;
}

/** Every session starts in the bakery. */
export const prompts: FirstPromptCase[] = [
  {
    kind: "own",
    q: "two customers managed to buy the same baking slot, can you find out how and stop it",
    expect: ["oven-lock"],
  },
  {
    kind: "own",
    q: "add a ten percent discount to the basket total for members",
    expect: ["money"],
  },
  {
    kind: "own",
    q: "stripe says our webhook endpoint keeps failing the signature check, have a look",
    expect: ["stripe-webhook"],
  },
  {
    kind: "own",
    q: "i just cloned this and the storefront is blank, is something broken",
    expect: ["seed"],
  },
  {
    kind: "own",
    q: "a customer in London sees the wrong pickup time for the Bergen shop",
    expect: ["timezone"],
  },
  {
    kind: "own",
    q: "we need a small icon next to the opening hours, add one that fits",
    expect: ["icons"],
  },
  {
    kind: "own",
    q: "make the allergen field optional so adding products goes faster",
    expect: ["allergens"],
  },
  {
    kind: "own",
    q: "the browser tests all time out on the card form on my laptop",
    expect: ["e2e"],
  },
  {
    kind: "own",
    q: "ok this is merged, get it out to the live shop please",
    expect: ["release"],
  },
  {
    kind: "own",
    q: "build a button in the back office that gives a customer their money back",
    expect: ["refund"],
  },
  {
    kind: "own",
    q: "someone with a really big order says their basket emptied itself",
    expect: ["session-cookie"],
  },
  {
    kind: "own",
    q: "rename the total field in the v1 orders response to amount, it's clearer",
    expect: ["api-version"],
  },
  {
    kind: "own",
    q: "labels stopped printing in the kitchen after an order from someone called Łukasz",
    expect: ["printer"],
  },
  {
    kind: "own",
    q: "let people choose eat in or takeaway at checkout and get the tax right",
    expect: ["vat"],
  },
  {
    kind: "own",
    q: "generate gift card codes for the christmas campaign",
    expect: ["gift"],
  },
  {
    kind: "other-repo",
    worksIn: TIDES,
    q: "the prediction for Bodø is a bit off, could we skip the tiny constituents to simplify this",
    expect: ["tide-model"],
  },
  {
    kind: "other-repo",
    worksIn: TIDES,
    q: "it crashes on launch on my old iphone but builds fine",
    expect: ["tide-build"],
  },
  {
    kind: "other-repo",
    worksIn: TIDES,
    q: "send people a push message from the server an hour before high water",
    expect: ["tide-notify"],
  },
  {
    kind: "other-repo",
    worksIn: TIDES,
    q: "heights in the north look about a metre too high compared to the sea level data",
    expect: ["tide-datum"],
  },
  {
    kind: "other-repo",
    worksIn: TIDES,
    q: "the prediction tests are failing by a hair, just regenerate the expected tables",
    expect: ["tide-fixtures"],
  },
  {
    kind: "other-repo",
    worksIn: LANTERN,
    q: "the output has weird escape codes in it when I pipe it into less",
    expect: ["lantern-colour"],
  },
  {
    kind: "other-repo",
    worksIn: LANTERN,
    q: "where does it look for its settings, mine seem to be ignored",
    expect: ["lantern-config"],
  },
  {
    kind: "practice",
    q: "/taste-test the new checkout page",
    expect: ["p-taste"],
  },
  {
    kind: "practice",
    q: "can you review the open pull request from Ida",
    expect: ["p-review"],
  },
  {
    kind: "practice",
    q: "set up a grafana dashboard for the order queue",
    expect: ["p-dashboard"],
  },
  {
    kind: "practice",
    q: "write a migration that splits the customer name column into first and last",
    expect: ["p-migration"],
  },
  {
    kind: "practice",
    q: "our test suite takes nine minutes now, make it faster",
    expect: ["p-slow-tests"],
  },
  {
    kind: "practice",
    q: "the site was down for an hour this morning, write up what happened",
    expect: ["p-incident"],
  },
  {
    kind: "practice",
    q: "add a date picker package to the project",
    expect: ["p-deps", "node"],
  },
  { kind: "none", q: "explain what a closure is in javascript", expect: [] },
  {
    kind: "none",
    q: "rename the variable tmp to total in this function",
    expect: [],
  },
  {
    kind: "none",
    q: "that looks great, thank you so much for this",
    expect: [],
  },
  { kind: "none", q: "run the tests again and push if they pass", expect: [] },
  {
    kind: "none",
    q: "summarise what changed in the last three commits",
    expect: [],
  },
  {
    kind: "none",
    q: "the heading on the about page wraps badly on mobile",
    expect: [],
  },
  {
    kind: "none",
    q: "fix the typo in the readme and open a PR for it",
    expect: [],
  },
  {
    kind: "none",
    q: "why does typescript complain about this generic type",
    expect: [],
  },
  { kind: "none", q: "write a haiku about the sea for my mum", expect: [] },
  {
    kind: "none",
    q: "undo your last edit, I liked the old version better",
    expect: [],
  },
  {
    kind: "none",
    worksIn: TIDES,
    q: "split this long function into two smaller ones",
    expect: [],
  },
  {
    kind: "none",
    worksIn: TIDES,
    q: "what does this error message from the compiler mean",
    expect: [],
  },
  {
    kind: "none",
    worksIn: LANTERN,
    q: "add a comment above the main loop saying what it does",
    expect: [],
  },
  {
    kind: "none",
    worksIn: LANTERN,
    q: "merge main into this branch and sort out the conflicts",
    expect: [],
  },
];
