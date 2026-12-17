# Capacité SRS du harness

La SRS (Software Requirements Specification) fait partie du **harness de développement**. Elle maintient la hiérarchie Epic → FR → DS → TC dans un backend documentaire et pilote la création des
tickets. Elle ajoute un outil de collaboration au projet, pas du code d'exécution à l'application générée.

## Vue d'ensemble

- ✅ **Contrat indépendant du backend** — toutes les opérations passent par un `SrsAdapter` choisi depuis `tools.srs.backend`.
- ✅ **Notion complet en v1** — `NotionSrsAdapter`, modèles Epic/FR, ingestion de notes, rédaction depuis le code, création des Stories et hook conversationnel.
- ✅ **Intégration au workflow** — les labels `srs:drafting`, `srs:update` et `srs:new` activent `ai-draft → human-review → spawning`.
- ✅ **Passage spec → tickets** — chaque page FR approuvée peut produire une sous-issue GitHub reliée à sa source canonique.
- ✅ **Évaluation continue** — l'agent propose l'ajout d'un UR, FR, DS ou TC détecté en conversation, ou la modification d'une FR existante, et attend l'approbation. Une FR existante est modifiée sur
  place, sur sa page et dans les tableaux qui la listent ; un UR, DS, TC ou NFR ne peut être qu'ajouté pour l'instant.

Notion est un **backend SRS v1 complet**, mais pas un adaptateur complet de suivi des tickets. GitHub Projects reste l'intégration de workflow v1 complète. Confluence et Markdown local restent sur la
feuille de route SRS.

## Ce qui est installé

1. La compétence générique `sf-srs` : modèles, orchestrateur `srs-cli.sh` et dispatch `SrsAdapter`.
2. La compétence du backend, aujourd'hui `sf-tool-notion`, avec `NotionSrsAdapter`.
3. La configuration `tools.srs.*` dans `.saasfoundry.json`, y compris l'éventuel `pendingIngestion` à usage unique.

```jsonc
{
  "tools": {
    "srs": {
      "enabled": true,
      "backend": "notion",
      "rootPage": {
        "id": "...",
        "url": "https://www.notion.so/...",
        "name": "My project — SRS root"
      },
      "pendingIngestion": {
        "sourceBackend": "notion",
        "sourceParent": { "id": "...", "url": "...", "name": "Existing notes" },
        "createdAt": "2026-04-21T10:00:00.000Z"
      }
    }
  }
}
```

`pendingIngestion` disparaît après la première écriture réussie des `DraftCandidate[]`.

## Installation

### À la création

Définissez `NOTION_API_TOKEN` dans l'environnement du shell qui lance `sf new` (par exemple via votre gestionnaire de secrets). Ne passez pas le jeton en argument et ne le collez pas dans une
conversation avec l'assistant.

```bash
sf new --non-interactive \
  --project-name my-saas \
  --structure monorepo \
  --srs-enable \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/..." \
  --srs-ingest-enable \
  --srs-ingest-parent-input "https://www.notion.so/legacy-notes-..."
```

### Dans un projet existant

Définissez `SF_UPDATE_NOTION_API_TOKEN` dans l'environnement avant de lancer :

```bash
sf update --add-modules srs \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/..."
```

L'installateur dépose les compétences, initialise la racine via `adapter.init()`, écrit le manifeste et enregistre l'ingestion demandée. Le token Notion doit avoir accès aux pages source et cible.

## CLI et agent, mêmes garde-fous

| Objectif                                     | CLI                                            | Demande à l'agent                                                                                    |
| -------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Vérifier le backend                          | `sf srs validate`                              | « Vérifie le backend SRS sans le modifier. »                                                         |
| Proposer depuis le code                      | `sf srs draft --from codebase --path .`        | « Propose les exigences manquantes sans les appliquer. »                                             |
| Prévisualiser les tickets d'un Epic          | `sf srs spawn --epic <url-or-id> --dry-run`    | « Prévisualise les tickets ; ne crée rien. »                                                         |
| Appliquer un correctif approuvé              | `sf srs apply-update --patch <path>`           | « Applique ce patch approuvé et rapporte le résultat. »                                              |
| Prévisualiser le changement d'une FR         | `sf srs apply-update --patch <path> --dry-run` | « Montre ce que cette modification de FR changerait dans le SRS ; ne l'applique pas. »               |
| Prévisualiser la remise en phase de la Story | `sf srs resync-story --fr <id> --dry-run`      | « Montre ce que changerait la remise en phase de la Story de cette FR amendée ; ne l'applique pas. » |

Une formulation naturelle ne supprime jamais les confirmations. Proposition, prévisualisation et application restent des actions distinctes.

## Les quatre flux principaux

| Flux                     | Entrée                                                           |
| ------------------------ | ---------------------------------------------------------------- |
| Rédiger depuis des notes | `browse` puis `draft --from notion-pages`                        |
| Rédiger depuis le code   | `draft --from codebase [--path <repo>]`                          |
| Créer les tickets        | réconciliation puis `spawn --ticket <parent> --epic <url-or-id>` |
| Faire évoluer la spec    | `apply-update` (`add-*`, `update-fr`, `update-epic`)             |

### Référence `srs-cli.sh`

```bash
srs-cli.sh validate
srs-cli.sh browse --parent <id>
srs-cli.sh draft --from notion-pages --ids id1,id2,...
srs-cli.sh draft --from codebase [--path <repo>]
srs-cli.sh write --spec /tmp/candidates.json
srs-cli.sh spawn --ticket 57 --epic <epic-page-url>
srs-cli.sh apply-update < patch.json
srs-cli.sh apply-update --dry-run < patch.json
srs-cli.sh resync-story --fr FR-AEX-014 --dry-run
srs-cli.sh eval
```

`apply-update` ajoute un UR, FR, DS, TC ou NFR, ou modifie sur place une FR existante (`update-fr`), ou le Scope et la Business Value d'une fonctionnalité ou d'une version (`update-epic`). `--dry-run`
prévisualise un correctif `update-fr` ou `update-epic` : l'ancienne et la nouvelle valeur de chaque cellule, sans rien écrire. `spawn --amendment --drafting-ticket <n>` crée l'unique Story d'un ticket
`srs:update`, à partir des lignes `Changed for #<n>` des pages FR (`--fr` la restreint).

`apply-update` n'écrit jamais dans un ticket : la Story générée depuis une FR amendée garde l'ancien texte jusqu'à ce que `resync-story` la remette en phase. Elle réécrit ce que le SRS a écrit et que
personne n'a modifié depuis, retient ce que le développeur a écrit, consigne chaque changement dans un commentaire, et se contente de commenter une Story qui a dépassé le premier statut. Voir
[`sf srs`](/fr/cli/sf-srs#remettre-en-phase-une-story-apres-l-amendement-de-sa-fr).

Codes communs : `0` succès, `2` entrée invalide, `3` backend absent, `4` backend inconnu, `5` exécution (ou backend qui ne sait pas modifier une page), `6` écriture partielle, `7` suppression de
`pendingIngestion` échouée.

## Pont obligatoire entre spec et ticket

Quand `tools.srs.backend` est défini, un ticket qui porte une exigence produit doit venir de sa page FR canonique. `create-ticket`, `create-subtask` et `create-epic` refusent une story ou un epic,
avec le code 2, sauf si le développeur passe `--bypass-srs <raison>` pour un véritable ticket méta ou un bootstrap antérieur à l'arborescence.

Un ticket qui ne correspond à aucune page SRS passe sans échappatoire quand le projet exempte son type. Par défaut :

- un **bug** : type `issue` (le rapport de bug), ou une `task` créée avec `--complexity bug` ;
- une **tâche interne** : une `task` créée avec `--internal` (montée de harness ou de dépendance, infrastructure, outillage), qui lui pose le label `internal`. Toute session peut le poser : ce n'est
  pas un label de nature, et il ne saute aucune étape de test. Le `--nature internal` du développeur compte aussi.

Le CLI inscrit le type sur le nouveau ticket sous un jeton facile à retrouver avec `grep` (`srs-exempt: bug`, `srs-exempt: internal-task`), la trace d'audit reste donc. Une `task` sans nature, et une
sous-tâche de type `task`, restent refusées. Le développeur restreint ou élargit la liste avec `sf srs ticket-gate exempt <bug|internal-task|task...|none>`, qui l'enregistre dans
`tools.srs.ticketGate.exempt` (`task` exempte toute tâche) ; `sf srs ticket-gate status` et `sf status` affichent la règle en vigueur. Une story et un epic ne sont jamais exemptés.

Un ticket qui rédige ou amende le SRS ne peut pas venir d'une page SRS, puisqu'il en écrit une. `create-ticket task "<titre>" --drafting <new|update>` (et `create-subtask … --type task --drafting …`)
le crée avec son label `srs:new` ou `srs:update` et un corps qui dit qu'il rédige le SRS, quels que soient les types exemptés, et sans échappatoire. Le label le place sous les garde-fous de rédaction
dès sa création : il avance avec `transition-drafting`, jamais par les statuts de test, et sa phase de spawning crée les tickets de livraison.

Un besoin produit suit donc toujours : **rédiger la FR → approuver → réconcilier → spawn**.

## Configuration

### `.saasfoundry.json → tools.srs.*`

| Clé                      | Rôle                                                                |
| ------------------------ | ------------------------------------------------------------------- |
| `enabled`                | Active le hook conversationnel et la protection spec → ticket       |
| `backend`                | `notion` en v1                                                      |
| `rootPage.{id,url,name}` | Racine où les nouveaux Epics sont créés                             |
| `pendingIngestion`       | Signal temporaire d'ingestion au prochain démarrage                 |
| `ticketGate.exempt`      | Types de ticket créés sans page SRS ; absent : bug et tâche interne |

Ne modifiez pas `pendingIngestion` à la main : le CLI en est propriétaire. `ticketGate` n'est écrit que par `sf srs ticket-gate`.

### Environnement du backend Notion

```env
NOTION_API_TOKEN="secret_..."
NOTION_API_VERSION="2025-09-03"
```

Le token se crée dans les intégrations Notion. Partagez explicitement l'intégration avec la page parente, ainsi qu'avec la source lorsque l'ingestion est activée.

## Feuille de route

- backends Confluence et Markdown local ;
- migration d'une SRS entre backends ;
- score de fraîcheur face au code ;
- modification sur place d'un UR, DS, TC ou NFR, et suppression : une FR existante se modifie sur place avec `update-fr`, références comprises (`urRefs`, `dsRefs`, `tcRefs`), dont les cellules Related
  FR des lignes UR, DS et TC suivent.

## Dépannage

### Backend absent — code 3

`tools.srs` manque dans le manifeste. Réactivez le module avec `sf update --add-modules srs` ou restaurez la configuration versionnée.

### Backend inconnu — code 4

La valeur n'est pas enregistrée. Le backend disponible aujourd'hui est `notion`.

### Refus de `create-subtask`

Rédigez et approuvez la FR, puis utilisez le spawner. Un bypass doit rester réservé au travail méta et expliquer sa raison.

### `pendingIngestion` reste présent

Le code 7 signifie que les pages ont été créées mais que le manifeste n'a pas pu être mis à jour. Vérifiez d'abord les pages et les permissions du fichier, puis reprenez l'opération de façon
contrôlée.

### L'agent ne propose jamais de mise à jour SRS en conversation

Vérifiez que `tools.srs.enabled` vaut `true` dans le manifeste. Le hook reste consultatif et applique les heuristiques du fichier `sf-srs/SKILL.md` ; il est volontairement silencieux lorsque le module
est désactivé.

## Mise à jour du projet

Le merge à trois voies de `sf update` protège les compétences modifiées localement. Gardez les personnalisations produit dans la documentation du projet pour recevoir plus facilement les améliorations
du harness.

L'adaptateur livré se trouve sous `src/tools/<backend>/srs.adapter.ts` dans le projet généré. `sf update` le fait évoluer tant que le fichier n'a pas été personnalisé localement.

## Étapes suivantes

- [Cycle de vie SRS](/fr/srs/lifecycle)
- [Tutoriel complet](/fr/srs/walkthrough)
- [Référence des scanners](/fr/srs/scanner-findings)
- [Mise à jour des projets](/fr/guide/updating-projects#activer-le-srs-sur-un-projet-existant)

## Commandes associées

- [`sf new --srs-enable`](/fr/cli/sf-new)
- [`sf update --add-modules srs`](/fr/cli/sf-update)
