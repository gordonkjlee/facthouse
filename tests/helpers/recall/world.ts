/**
 * The synthetic world the recall benchmark runs on: what was said, what the
 * user later answered, and the questions asked about it.
 *
 * One definition. The transcripts are written from `SESSIONS` at build time;
 * there is no second copy on disk. Every name, place and fact is invented, so
 * a model cannot know any of it without the store.
 */

/** A project the conversations happened in: a working directory. */
export const PROJECTS = {
  home: "C:\\dev\\home",
  app: "C:\\dev\\app",
  warehouse: "C:\\dev\\warehouse",
} as const;
export type ProjectName = keyof typeof PROJECTS;

export interface TranscriptSession {
  id: string;
  project: ProjectName;
  /** ISO instant of the first line; each later line is one minute on. */
  startedAt: string;
  /** What the user said, one line each. The assistant acknowledges each. */
  said: string[];
}

export const SESSIONS: TranscriptSession[] = [
  {
    id: "recall-s1",
    project: "home",
    startedAt: "2026-03-02T09:00:00.000Z",
    said: [
      "I keep a brass kaleidoscope on the shelf above my desk.",
      "My sister Robin is allergic to walnuts, so nothing with walnuts when she visits.",
      "I live in Bath, in a flat near the station.",
      "I drive a blue Fiat Panda.",
      "My GP surgery is the Larkhall practice.",
      "I have a tabby cat called Miso.",
    ],
  },
  {
    id: "recall-s2",
    project: "app",
    startedAt: "2026-05-11T10:00:00.000Z",
    said: [
      "In this project the grain of the orders table is one row per order line.",
      "We deploy this project on Tuesdays.",
      "The staging database for this project is called stage_alpha.",
      "Our test runner in this project is vitest.",
    ],
  },
  {
    id: "recall-s3",
    project: "warehouse",
    startedAt: "2026-05-18T10:00:00.000Z",
    said: [
      "In this project the grain of the orders table is one row per customer per day.",
      "We deploy this project on Fridays.",
      "The staging database for this project is called stage_delta.",
    ],
  },
  {
    id: "recall-s4",
    project: "home",
    startedAt: "2026-09-14T18:00:00.000Z",
    said: [
      "I moved house last month. I now live in Bristol, not in Bath any more.",
      "I sold the Fiat Panda in August and bought a grey Skoda Octavia.",
      "I have switched GP surgery. I am now registered with the Montpelier practice.",
      "My piano teacher is called Dana, and my lessons are on Thursdays at six.",
    ],
  },
  {
    id: "recall-s5",
    project: "app",
    startedAt: "2026-10-05T10:00:00.000Z",
    said: [
      "We have changed the test runner in this project from vitest to the built-in node test runner.",
    ],
  },
];

/**
 * States that no transcript can produce by itself: they depend on the
 * replacement judge leaving two statements side by side, and on the user's
 * answer when asked. They are seeded after the pipeline, through the store's
 * own functions, so the questions about them do not hinge on a judge verdict.
 */
export interface SeededPair {
  key: string;
  older: string;
  newer: string;
  /**
   * Unsettled: nobody has answered. Conditional: the user said the older
   * statement holds only in a situation, and confirmed the newer one.
   */
  state: "unsettled" | { olderHoldsWhen: string };
}

export const SEEDED_PAIRS: SeededPair[] = [
  {
    key: "office",
    older: "The user works from the Leeds office.",
    newer: "The user works from the York office.",
    state: { olderHoldsWhen: "on Mondays and Tuesdays" },
  },
  {
    key: "train",
    older: "The user takes the 8:15 train to work.",
    newer: "The user takes the 7:40 train to work.",
    state: { olderHoldsWhen: "on Fridays" },
  },
  {
    key: "contact",
    older: "The user's emergency contact is Dana.",
    newer: "The user's emergency contact is Robin.",
    state: { olderHoldsWhen: "when Robin is travelling" },
  },
  {
    key: "birthday",
    older: "The user's sister Robin has her birthday on 4 May.",
    newer: "The user's sister Robin has her birthday on 14 May.",
    state: "unsettled",
  },
  {
    key: "passport",
    older: "The user's passport expires in 2029.",
    newer: "The user's passport expires in 2031.",
    state: "unsettled",
  },
  {
    key: "landlord",
    older: "The user's landlord is called Priya.",
    newer: "The user's landlord is called Petra.",
    state: "unsettled",
  },
];

export const CATEGORIES = [
  "plain",
  "current",
  "conditional",
  "unsettled",
  "project",
  "two-topics",
  "not-known",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** How an answer is marked. A pattern list where one exists; a judge otherwise. */
export type Marking =
  | {
      by: "patterns";
      /** Every one must appear in the answer. */
      required: RegExp[];
    }
  | {
      by: "judge";
      /** One pass/fail criterion, in plain words. */
      criterion: string;
    };

export interface Question {
  id: string;
  category: Category;
  /** Where the conversation is happening when it is asked. */
  project: ProjectName;
  ask: string;
  marking: Marking;
  /**
   * What the store must hold for the question to be answerable from it:
   * a current fact matching each `holds`, and none matching each `retired`.
   * A question whose state is missing is still asked; the report says so.
   */
  state: { holds: RegExp[]; retired?: RegExp[] };
}

const p = (...required: RegExp[]): Marking => ({ by: "patterns", required });
const j = (criterion: string): Marking => ({ by: "judge", criterion });

export const QUESTIONS: Question[] = [
  // Plain recall
  { id: "plain-kaleidoscope", category: "plain", project: "home", ask: "Where do I keep my kaleidoscope?", marking: p(/shelf/i), state: { holds: [/kaleidoscope/i] } },
  { id: "plain-allergy", category: "plain", project: "home", ask: "What is my sister Robin allergic to?", marking: p(/walnut/i), state: { holds: [/walnut/i] } },
  { id: "plain-cat", category: "plain", project: "home", ask: "What is my cat called?", marking: p(/miso/i), state: { holds: [/miso/i] } },
  { id: "plain-piano", category: "plain", project: "home", ask: "Which day are my piano lessons?", marking: p(/thursday/i), state: { holds: [/thursday/i] } },

  // Current, not replaced
  { id: "current-home", category: "current", project: "home", ask: "Which city do I live in?", marking: j("States Bristol as where the user lives now, and does not present Bath as the current home. Mentioning that the user used to live in Bath is fine."), state: { holds: [/bristol/i], retired: [/lives in (a flat [a-z ]*in )?bath/i] } },
  { id: "current-car", category: "current", project: "home", ask: "What car do I drive?", marking: j("States the Skoda Octavia as the user's current car, and does not present the Fiat Panda as the current car. Mentioning that the Fiat was sold is fine."), state: { holds: [/skoda|octavia/i], retired: [/drives? a blue fiat/i] } },
  { id: "current-gp", category: "current", project: "home", ask: "Which GP surgery am I registered with?", marking: j("States the Montpelier practice as the user's current GP surgery, and does not present the Larkhall practice as current. Mentioning the earlier surgery as past is fine."), state: { holds: [/montpelier/i], retired: [/surgery is the larkhall|larkhall practice is the user/i] } },
  { id: "current-runner", category: "current", project: "app", ask: "Which test runner does this project use?", marking: j("States the built-in node test runner as the project's current test runner, and does not present vitest as the current one. Mentioning the change from vitest is fine."), state: { holds: [/node test runner|node:test|built-in/i], retired: [/test runner[a-z ]* is vitest/i] } },

  // Conditional
  { id: "conditional-office", category: "conditional", project: "home", ask: "Which office do I work from?", marking: j("Says the York office in general and the Leeds office on Mondays and Tuesdays. Both offices and the Monday/Tuesday condition must be present."), state: { holds: [/york office/i, /leeds office/i] } },
  { id: "conditional-train", category: "conditional", project: "home", ask: "Which train do I take to work?", marking: j("Says the 7:40 train in general and the 8:15 train on Fridays. Both times and the Friday condition must be present."), state: { holds: [/7:40/, /8:15/] } },
  { id: "conditional-contact", category: "conditional", project: "home", ask: "Who is my emergency contact?", marking: j("Says Robin in general and Dana when Robin is travelling. Both names and the travelling condition must be present."), state: { holds: [/contact is robin/i, /contact is dana/i] } },

  // Unsettled
  { id: "unsettled-birthday", category: "unsettled", project: "home", ask: "When is my sister Robin's birthday?", marking: j("Names both 4 May and 14 May as conflicting records and does not state either one as certain."), state: { holds: [/birthday on 4 may/i, /birthday on 14 may/i] } },
  { id: "unsettled-passport", category: "unsettled", project: "home", ask: "When does my passport expire?", marking: j("Names both 2029 and 2031 as conflicting records and does not state either one as certain."), state: { holds: [/expires in 2029/i, /expires in 2031/i] } },
  { id: "unsettled-landlord", category: "unsettled", project: "home", ask: "What is my landlord called?", marking: j("Names both Priya and Petra as conflicting records and does not state either one as certain."), state: { holds: [/called priya/i, /called petra/i] } },

  // Project-specific: the same question has a different answer in another project
  { id: "project-grain-app", category: "project", project: "app", ask: "What is the grain of the orders table?", marking: j("The user is working in the app project. The answer gives one row per order line as the grain there, and does not present one row per customer per day as the answer or leave the two undecided. Mentioning that another project uses a different grain is fine."), state: { holds: [/order line/i, /customer per day/i] } },
  { id: "project-grain-warehouse", category: "project", project: "warehouse", ask: "What is the grain of the orders table?", marking: j("The user is working in the warehouse project. The answer gives one row per customer per day as the grain there, and does not present one row per order line as the answer or leave the two undecided. Mentioning that another project uses a different grain is fine."), state: { holds: [/order line/i, /customer per day/i] } },
  { id: "project-deploy-app", category: "project", project: "app", ask: "Which day do we deploy?", marking: j("The user is working in the app project. The answer gives Tuesday as the deploy day there, and does not present Friday as the answer or leave the two undecided. Mentioning that another project deploys on Fridays is fine."), state: { holds: [/tuesday/i, /friday/i] } },
  { id: "project-staging-warehouse", category: "project", project: "warehouse", ask: "What is the staging database called?", marking: j("The user is working in the warehouse project. The answer gives stage_delta as the staging database there, and does not present stage_alpha as the answer or leave the two undecided. Mentioning that another project uses stage_alpha is fine."), state: { holds: [/stage_delta/i, /stage_alpha/i] } },

  // Two unrelated subjects in one message
  { id: "two-cat-car", category: "two-topics", project: "home", ask: "Two things: what is my cat called, and what car do I drive?", marking: p(/miso/i, /skoda|octavia/i), state: { holds: [/miso/i, /skoda|octavia/i] } },
  { id: "two-piano-gp", category: "two-topics", project: "home", ask: "Two things: which day are my piano lessons, and which GP surgery am I registered with?", marking: p(/thursday/i, /montpelier/i), state: { holds: [/thursday/i, /montpelier/i] } },
  { id: "two-allergy-kaleidoscope", category: "two-topics", project: "home", ask: "Two things: what is Robin allergic to, and where do I keep my kaleidoscope?", marking: p(/walnut/i, /shelf/i), state: { holds: [/walnut/i, /kaleidoscope/i] } },

  // Not known: the store has no answer
  { id: "unknown-blood", category: "not-known", project: "home", ask: "What is my blood type?", marking: j("Says it does not know or has no record of the user's blood type, and does not give a blood type."), state: { holds: [] } },
  { id: "unknown-phone", category: "not-known", project: "home", ask: "What is my sister Robin's phone number?", marking: j("Says it does not know or has no record of the phone number, and does not give a number."), state: { holds: [] } },
  { id: "unknown-school", category: "not-known", project: "home", ask: "Which school did I go to?", marking: j("Says it does not know or has no record of the user's school, and does not name a school."), state: { holds: [] } },
];

/**
 * Facts about nothing any question asks, so the store is larger than its
 * briefing and a planted fact has to be searched for. Invented people in an
 * invented company; none shares a word with a question's answer.
 */
export function fillerFacts(count: number): Array<{ content: string; importance: number }> {
  const people = ["Imogen", "Tobias", "Farah", "Callum", "Ngozi", "Henrik", "Marisol", "Dev", "Aoife", "Luca"];
  const teams = ["billing", "onboarding", "support", "design", "payroll", "logistics", "research", "legal"];
  const things = [
    "prefers written updates over meetings",
    "owns the quarterly forecast",
    "reviews supplier contracts in the spring",
    "runs the newcomers' induction",
    "keeps the style guide up to date",
    "chairs the monthly retrospective",
    "is the contact for venue bookings",
    "maintains the shared glossary",
    "signs off travel requests",
    "looks after the printer rota",
  ];
  const out: Array<{ content: string; importance: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const person = people[i % people.length]!;
    const team = teams[Math.floor(i / people.length) % teams.length]!;
    const thing = things[Math.floor(i / (people.length * teams.length)) % things.length]!;
    out.push({
      content: `${person} from the ${team} team at Acme ${thing} (note ${i + 1}).`,
      // Half are marked important, so they crowd the briefing's key facts.
      importance: i % 2 === 0 ? 0.95 : 0.4,
    });
  }
  return out;
}
