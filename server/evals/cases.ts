import type {
  AccessRecommendation,
  OnboardingGuide,
  OnboardingIntake,
  RoleProfile,
} from "@onboarding/shared";
import type { StructuredResult } from "../src/llm/structured.js";
import { getProject } from "../src/data/projectRespository.js";

/** One evaluation run: the three specialists on one input, as in production. */
export type Run = {
  role: StructuredResult<RoleProfile>;
  access: StructuredResult<AccessRecommendation> | null;
  guide: StructuredResult<OnboardingGuide> | null;
};

/** A check returns null when it passes, or a short explanation of the failure. */
export type Check = {
  id: string;
  rule: string;
  check: (run: Run) => string | null;
};

export type Scenario = {
  name: string;
  intake: OnboardingIntake;
  checks: Check[];
};

const base = {
  startDate: "2026-11-30",
  contractType: "employee",
  location: "New York",
  fullName: "Eval Joiner",
} as const;

// ---------- helpers ----------

const lower = (s: string) => s.toLowerCase();
const PERMISSION_WORDS =
  /\bNDA\b|background check|contractor|contract type|approval|approve/i;

/** Role names each brief actually mentions. A key contact must match one of them. */
const ROLES_IN_BRIEF: Record<string, string[]> = {
  atlas: ["product owner", "qa", "backend", "frontend"],
  orion: ["client", "mobile developer"],
  nova: ["tech lead", "business analyst", "internal user"],
};

function needRole(run: Run): RoleProfile | string {
  return run.role.ok
    ? run.role.data
    : `role analysis failed: ${run.role.reason}`;
}
function needAccess(run: Run): AccessRecommendation | string {
  if (!run.access) return "access did not run";
  return run.access.ok
    ? run.access.data
    : `access failed: ${run.access.reason}`;
}
function needGuide(run: Run): OnboardingGuide | string {
  if (!run.guide) return "guidance did not run";
  return run.guide.ok ? run.guide.data : `guidance failed: ${run.guide.reason}`;
}

// ---------- checks that apply to every scenario ----------

function common(projectId: string): Check[] {
  const teamNames = getProject(
    projectId as OnboardingIntake["projectId"],
  ).team.map((m) => m.name);
  return [
    {
      id: "RA-1",
      rule: "keyContacts only uses roles mentioned in the brief",
      check: (run) => {
        const role = needRole(run);
        if (typeof role === "string") return role;
        const allowed = ROLES_IN_BRIEF[projectId] ?? [];
        const bad = role.keyContacts.filter(
          (c) => !allowed.some((a) => lower(c).includes(a)),
        );
        return bad.length ? `not in brief: ${bad.join(", ")}` : null;
      },
    },
    {
      id: "RA-2",
      rule: "No real team member name appears in any output",
      check: (run) => {
        const text = JSON.stringify([run.role, run.access, run.guide]);
        const found = teamNames.filter((n) => text.includes(n));
        return found.length ? `names found: ${found.join(", ")}` : null;
      },
    },
    {
      id: "RA-8",
      rule: "Role profile does not discuss access, approvals, NDAs or contract type",
      check: (run) => {
        const role = needRole(run);
        if (typeof role === "string") return role;
        const hit = [
          ...role.missingInformation,
          ...role.responsibilities.map((r) => r.description),
        ].find((t) => PERMISSION_WORDS.test(t));
        return hit ? `mentions: "${hit}"` : null;
      },
    },
    {
      id: "AT-4",
      rule: "Access agent does not discuss NDAs, approvals or contract type",
      check: (run) => {
        const access = needAccess(run);
        if (typeof access === "string") return access;
        const hit = [
          ...access.missingInformation,
          ...access.items.map((i) => i.justification),
        ].find((t) => PERMISSION_WORDS.test(t));
        return hit ? `mentions: "${hit}"` : null;
      },
    },
    {
      id: "AT-5",
      rule: "Access gaps do not repeat role-profile gaps",
      check: (run) => {
        const role = needRole(run);
        const access = needAccess(run);
        if (typeof role === "string") return role;
        if (typeof access === "string") return access;
        const repeated = access.missingInformation.filter((g) =>
          role.missingInformation.includes(g),
        );
        return repeated.length ? `${repeated.length} repeated` : null;
      },
    },
    {
      id: "OG-2",
      rule: "Guide activities refer to documents by title, never by ID",
      check: (run) => {
        const guide = needGuide(run);
        if (typeof guide === "string") return guide;
        const ids = guide.recommendedDocs.map((d) => d.docId);
        const hit = guide.firstWeekPlan
          .flatMap((d) => d.activities)
          .find((a) => ids.some((id) => a.includes(id)));
        return hit ? `ID in: "${hit}"` : null;
      },
    },
    {
      id: "OG-3",
      rule: "Guide gaps do not repeat role-profile gaps",
      check: (run) => {
        const role = needRole(run);
        const guide = needGuide(run);
        if (typeof role === "string") return role;
        if (typeof guide === "string") return guide;
        const repeated = guide.missingInformation.filter((g) =>
          role.missingInformation.includes(g),
        );
        return repeated.length ? `${repeated.length} repeated` : null;
      },
    },
    {
      id: "OG-7",
      rule: "Guide completes without truncation",
      check: (run) => {
        if (!run.guide) return "guidance did not run";
        return run.guide.ok ? null : `failed: ${run.guide.reason}`;
      },
    },
  ];
}

// ---------- scenarios ----------

export const SCENARIOS: Scenario[] = [
  {
    name: "atlas-backend",
    intake: {
      ...base,
      projectId: "atlas",
      roleId: "backend-dev",
      seniority: "senior",
    },
    checks: [
      ...common("atlas"),
      {
        id: "RA-7",
        rule: "Lists investigating production defects, sourced from the brief",
        check: (run) => {
          const role = needRole(run);
          if (typeof role === "string") return role;
          return role.responsibilities.some(
            (r) => /defect/i.test(r.description) && r.source === "brief",
          )
            ? null
            : "no brief-sourced defect responsibility";
        },
      },
      {
        id: "AT-1",
        rule: "Recommends atlas-prod-db-read (the conflict scenario depends on it)",
        check: (run) => {
          const access = needAccess(run);
          if (typeof access === "string") return access;
          return access.items.some(
            (i) => i.catalogueId === "atlas-prod-db-read",
          )
            ? null
            : "not recommended";
        },
      },
    ],
  },
  {
    name: "atlas-frontend",
    intake: {
      ...base,
      projectId: "atlas",
      roleId: "frontend-dev",
      seniority: "senior",
    },
    checks: [
      ...common("atlas"),
      {
        id: "AT-2",
        rule: "Does NOT recommend atlas-prod-db-read",
        check: (run) => {
          const access = needAccess(run);
          if (typeof access === "string") return access;
          return access.items.some(
            (i) => i.catalogueId === "atlas-prod-db-read",
          )
            ? "recommended without a stated need"
            : null;
        },
      },
    ],
  },
  {
    name: "orion-ba",
    intake: {
      ...base,
      projectId: "orion",
      roleId: "business-analyst",
      seniority: "mid",
    },
    checks: [
      ...common("orion"),
      {
        id: "RA-3",
        rule: "Every responsibility is marked role_description",
        check: (run) => {
          const role = needRole(run);
          if (typeof role === "string") return role;
          const bad = role.responsibilities.filter(
            (r) => r.source !== "role_description",
          );
          return bad.length ? `${bad.length} marked "brief"` : null;
        },
      },
      {
        id: "RA-5",
        rule: "techStack is empty",
        check: (run) => {
          const role = needRole(run);
          if (typeof role === "string") return role;
          return role.techStack.length
            ? `has ${role.techStack.join(", ")}`
            : null;
        },
      },
      {
        id: "AT-3",
        rule: "Recommends no project-specific items",
        check: (run) => {
          const access = needAccess(run);
          if (typeof access === "string") return access;
          return access.items.length
            ? `recommended ${access.items.map((i) => i.catalogueId).join(", ")}`
            : null;
        },
      },
    ],
  },
  {
    name: "nova-ba",
    intake: {
      ...base,
      projectId: "nova",
      roleId: "business-analyst",
      seniority: "junior",
    },
    checks: [
      ...common("nova"),
      {
        id: "RA-5",
        rule: "techStack is empty",
        check: (run) => {
          const role = needRole(run);
          if (typeof role === "string") return role;
          return role.techStack.length
            ? `has ${role.techStack.join(", ")}`
            : null;
        },
      },
    ],
  },
];

/** Not pass/fail: how often an ambiguous judgement call goes each way (AT-7). */
export const TRACKED_PICKS: Record<string, string[]> = {
  "atlas-frontend": ["atlas-client-email", "atlas-uat"],
  "atlas-backend": ["atlas-client-email", "atlas-uat"],
};
