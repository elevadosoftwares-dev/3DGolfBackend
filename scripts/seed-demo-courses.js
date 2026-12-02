// Development only: creates two published sample courses (with prices and free preview
// lessons) through the admin API, so the student store can be tried locally.
//   node scripts/seed-demo-courses.js [adminEmail] [adminPassword]
// Needs the API running (API_PUBLIC_URL). Skips courses whose slug already exists.
const env = require("../src/config/env");

const API = env.API_PUBLIC_URL.replace(/\/+$/, "");
const [email = env.SEED_ADMIN_EMAIL ?? process.env.SEED_ADMIN_EMAIL, password = process.env.SEED_ADMIN_PASSWORD] = process.argv.slice(2);

const COURSES = [
  {
    slug: "foundation-certification",
    title: "3D Golf Foundation Certification",
    summary: "Learn the 3D Golf Decoded fundamentals: setup, swing sequence and ball-flight laws.",
    description:
      "## What you'll learn\n\n- How the body moves in three dimensions during the swing\n- Setup and alignment checks you can use with any student\n- Ball-flight laws and how to read them\n\n## Who this course is for\n\nCoaches and keen golfers starting the 3D Golf Decoded pathway.",
    accessDurationDays: 365,
    prices: [{ currency: "GBP", amountMinor: 19900 }, { currency: "USD", amountMinor: 24900 }, { currency: "EUR", amountMinor: 22900 }],
    modules: [
      { title: "Welcome", lessons: [{ title: "Welcome to the course", minutes: 5, preview: true }, { title: "How the certification works", minutes: 8, preview: true }] },
      { title: "Setup fundamentals", lessons: [{ title: "Posture and balance", minutes: 15 }, { title: "Grip and alignment", minutes: 12 }] },
      { title: "Ball-flight laws", lessons: [{ title: "Face and path", minutes: 18 }, { title: "Reading divots", minutes: 10 }] },
    ],
  },
  {
    slug: "master-certification",
    title: "3D Golf Master Certification",
    summary: "Advanced 3D analysis, coaching plans and assessment for experienced coaches.",
    description: "## What you'll learn\n\n- Advanced kinematic sequence analysis\n- Building coaching plans from 3D data\n- Assessing players and tracking progress",
    accessDurationDays: 730,
    prices: [{ currency: "GBP", amountMinor: 49900 }, { currency: "USD", amountMinor: 62900 }, { currency: "EUR", amountMinor: 57900 }],
    modules: [
      { title: "Introduction", lessons: [{ title: "Course overview", minutes: 6, preview: true }] },
      { title: "Advanced analysis", lessons: [{ title: "Kinematic sequence", minutes: 25 }, { title: "Pressure and force", minutes: 20 }] },
    ],
  },
];

async function call(method, path, token, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

async function main() {
  if (env.isProduction) throw new Error("Refusing to seed demo courses in production");
  if (!email || !password) throw new Error("Pass the admin email and password");
  const { accessToken: token } = await call("POST", "/api/admin/auth/login", null, { email, password });
  const existing = await call("GET", "/api/admin/courses?pageSize=100", token);
  for (const c of COURSES) {
    if (existing.data.some((e) => e.slug === c.slug)) {
      console.log(`exists   ${c.slug}`);
      continue;
    }
    const course = await call("POST", "/api/admin/courses", token, {
      slug: c.slug, title: c.title, summary: c.summary, description: c.description, accessDurationDays: c.accessDurationDays,
    });
    await call("PUT", `/api/admin/courses/${course.id}/prices`, token, { prices: c.prices });
    for (const m of c.modules) {
      const mod = await call("POST", `/api/admin/courses/${course.id}/modules`, token, { languageCode: "en", title: m.title });
      for (const l of m.lessons) {
        const lesson = await call("POST", `/api/admin/courses/${course.id}/modules/${mod.id}/lessons`, token, {
          type: "text", estimatedMinutes: l.minutes, languageCode: "en", title: l.title,
          body: `## ${l.title}\n\nSample lesson text for **${c.title}**. Replace it with the real content in the admin panel.`,
        });
        if (l.preview) await call("PATCH", `/api/admin/courses/${course.id}/lessons/${lesson.id}`, token, { isPreview: true });
      }
    }
    await call("POST", `/api/admin/courses/${course.id}/publish`, token, { languages: ["en"], changeNote: "Demo content" });
    console.log(`created  ${c.slug}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
