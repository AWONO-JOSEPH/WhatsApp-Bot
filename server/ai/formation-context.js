/**
 * Réduit le JSON injecté dans le prompt Ollama pour accélérer la génération.
 */

const STOP = new Set([
  "les",
  "des",
  "une",
  "pour",
  "avec",
  "dans",
  "est",
  "que",
  "qui",
  "vous",
  "votre",
  "notre",
  "cette",
  "comment",
  "merci",
  "bonjour",
  "bonsoir",
  "salut",
  "plus",
  "tout",
  "tous",
  "bien",
  "jour",
  "soir",
  "peut",
  "faire",
  "avez",
  "avoir",
  "être",
  "suis",
  "cest",
  "pas",
  "oui",
  "non",
  "the",
  "and",
]);

/** Mots trop larges : ils matchent presque tout le JSON et gonflent le contexte. */
const GENERIC = new Set([
  "formation",
  "formations",
  "informations",
  "information",
  "demande",
  "question",
  "details",
  "detail",
  "detaille",
  "globale",
  "possible",
  "avoir",
]);

function fold(s) {
  return String(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function tokenizeUserMessage(msg) {
  const raw =
    fold(msg)
      .replace(/['’]/g, " ")
      .match(/[a-z0-9]{3,}/g) || [];
  return raw.filter((t) => !STOP.has(t) && !GENERIC.has(t));
}

function scoreBlock(tokens, block) {
  const hay = fold(JSON.stringify(block));
  let score = 0;
  for (const t of tokens) {
    const w = fold(t);
    if (hay.includes(w)) {
      score += w.length >= 5 ? 4 : 2;
    }
  }
  return score;
}

/**
 * @param {string} message
 * @param {unknown[]} allFormations
 * @returns {{ kind: 'blocks', blocks: unknown[] } | { kind: 'compact' }}
 */
function selectFormationContext(message, allFormations) {
  const tokens = tokenizeUserMessage(message);
  if (tokens.length === 0) {
    return { kind: "compact" };
  }

  const foldedMsg = fold(message);
  const langIntent =
    /\b(langue|langues|anglais|francais|allemand|chinois|espagnol|italien|russe|arabe|toefl|ielts|toeic|a1|a2|b1|b2|c1)\b/i.test(
      foldedMsg
    );

  let scored = allFormations.map((block) => ({
    block,
    score: scoreBlock(tokens, block),
  }));

  if (langIntent) {
    scored = scored.map(({ block, score }) => {
      const t = block?.type || "";
      if (t.includes("Langues")) {
        return { block, score: score * 4 + 12 };
      }
      if (t.includes("Auto")) {
        return { block, score: score * 0.25 };
      }
      return { block, score };
    });
  }

  scored.sort((a, b) => b.score - a.score);

  const best = scored[0]?.score || 0;
  if (best < 2) {
    return { kind: "compact" };
  }

  const picked = [];
  for (const { block, score } of scored) {
    if (score >= Math.max(2, best * 0.35)) {
      picked.push(simplifyLanguesBlockIfNeeded(block));
    }
  }
  return { kind: "blocks", blocks: picked };
}

/**
 * Le bloc « Cours de langues » contient un arbre d’examens très volumineux ;
 * on le garde factuel mais court pour accélérer Ollama.
 */
function simplifyLanguesBlockIfNeeded(block) {
  if (!block || block.type !== "Cours de Langues Étrangères") {
    return block;
  }
  const out = {
    type: block.type,
    sous_categories: [],
  };
  for (const sc of block.sous_categories || []) {
    if (String(sc.nom || "").includes("Générale")) {
      out.sous_categories.push({
        nom: sc.nom,
        duree_formation: sc.duree_formation,
        frais_inscription: sc.frais_inscription,
        cout_formation: sc.cout_formation,
        diplome_national: sc.diplome_national,
        diplome_international: sc.diplome_international,
        langues: sc.langues,
      });
    } else {
      const examens = {};
      if (sc.examens && typeof sc.examens === "object") {
        for (const [lang, arr] of Object.entries(sc.examens)) {
          if (Array.isArray(arr) && arr.length) {
            examens[lang] =
              arr.length > 2
                ? `${arr.slice(0, 2).join(", ")} (+${arr.length - 2} autre(s))`
                : arr.join(", ");
          }
        }
      }
      out.sous_categories.push({
        nom: sc.nom,
        frais_inscription: sc.frais_inscription,
        cout_formation: sc.cout_formation,
        examens,
      });
    }
  }
  return out;
}

function buildCompactFormationSummary(allFormations) {
  const lines = [];
  for (const f of allFormations) {
    if (!f || typeof f !== "object") continue;
    const t = f.type;
    if (t === "Auto-École") {
      lines.push(
        `• Auto-École : ${f.duree_formation || "?"} — inscription ${f.frais_inscription || "?"}, formation ${f.cout_formation || "?"}.`
      );
    } else if (t === "Formation Diplômante") {
      lines.push(
        `• Formation diplômante (DQP/CQP) : cours ${f.duree_formation || "?"}, stage ${f.stage || "?"}, durée totale indiquée ${f.duree_totale || "?"} — ${f.cout_formation || "?"} + frais ${f.frais_inscription || "?"}. Filières : liste dans les données complètes ; citer celles qui correspondent à la question du prospect.`
      );
    } else if (t === "Formation Accélérée") {
      lines.push(
        `• Formation accélérée (certificat) : cours ${f.duree_formation || "?"}, stage ${f.stage || "?"}, durée totale ${f.duree_totale || "?"} — ${f.cout_formation || "?"} + frais ${f.frais_inscription || "?"}.`
      );
    } else if (t === "Cours de Langues Étrangères") {
      lines.push(
        `• Cours de langues : voir sous-catégories (frais, examens) dans les données complètes si le prospect demande les langues.`
      );
    }
  }
  return lines.join("\n");
}

module.exports = {
  selectFormationContext,
  buildCompactFormationSummary,
};
