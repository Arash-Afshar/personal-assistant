/**
 * Memory screen: profile, project cards, digests; save via PUT /api/memory/profile.
 */

import { api } from "./api.mjs";
import { escapeHtml } from "./util.mjs";

export async function loadMemory() {
  const body = await api("/api/memory");
  return {
    profile: String(body.profile ?? body.profile_text ?? ""),
    projects: Array.isArray(body.projects) ? body.projects : [],
    digests: Array.isArray(body.digests) ? body.digests : [],
  };
}

export async function saveProfile(text) {
  return api("/api/memory/profile", {
    method: "PUT",
    body: JSON.stringify({ text: String(text ?? "") }),
  });
}

function projectCard(project) {
  const name = escapeHtml(project.name || project.title || project.id || "Project");
  const sub = escapeHtml(project.summary || project.subtitle || project.cwd || "");
  return `
    <div class="card-block" data-memory-project="${escapeHtml(project.id || "")}">
      <h2>${name}</h2>
      ${sub ? `<p>${sub}</p>` : `<p class="muted">No summary yet.</p>`}
    </div>
  `;
}

function digestCard(digest) {
  const title = escapeHtml(digest.title || digest.label || "Digest");
  const body = escapeHtml(digest.body || digest.text || digest.summary || "");
  const when = escapeHtml(digest.ts || digest.created_at || digest.date || "");
  return `
    <div class="card-block">
      <h2>${title}</h2>
      ${when ? `<p class="meta">${when}</p>` : ""}
      ${body ? `<p>${body}</p>` : ""}
    </div>
  `;
}

export function memoryHtml({
  profile = "",
  projects = [],
  digests = [],
  saving = false,
  error = "",
  notice = "",
} = {}) {
  const projectBlocks = projects.length
    ? projects.map(projectCard).join("")
    : `<p class="empty">No project memories yet.</p>`;
  const digestBlocks = digests.length
    ? digests.map(digestCard).join("")
    : `<p class="empty">No digests yet.</p>`;

  return `
    <div class="scroll">
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      ${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}
      <div class="field">
        <span>Profile</span>
        <textarea data-memory-profile rows="8" placeholder="Who you are, preferences, durable facts…">${escapeHtml(profile)}</textarea>
      </div>
      <button class="send block" type="button" data-memory-save ${saving ? "disabled" : ""}>
        ${saving ? "Saving…" : "Save profile"}
      </button>
      <h2 class="lede" style="margin-top:20px">Projects</h2>
      ${projectBlocks}
      <h2 class="lede">Digests</h2>
      ${digestBlocks}
    </div>
  `;
}
