# Système de workflow

Le harness de développement SaaSFoundryAI transforme la politique de livraison en fichiers projet, commandes protégées et état de board. Les humains et les agents de développement lisent le même
`.saasfoundry.json` ; aucun des deux n’a besoin de reconstituer le processus à partir de l’historique d’une conversation.

## Ce qu’installe le harness

- `sf-workflow` — le routeur, les garde-fous et les instructions de chaque statut ;
- un skill d’outil de board — `sf-tool-github-projects` pour le parcours v1 complet ;
- la politique de branches, commits, pull requests et statuts dans `.saasfoundry.json` ;
- des profils de complexité pour adapter l’analyse et la revue ;
- des règles pour les tickets enfants natifs, plans de test et preuves de fusion.

Le workflow est indépendant de l’agent de développement. Claude Code peut utiliser son point d’entrée dédié ; Codex, Gemini CLI, Kimi Code, Qwen Code et les hôtes génériques consomment les
instructions partagées et les skills `sf-*` installés selon leurs capacités natives.

## Choisir la forme du workflow

### Équipe : `saasfoundry`

```text
Backlog → Ready → In progress → AI testing → Human testing → In review → Done
```

C’est le workflow complet documenté sur ce site.

- **`Human testing` signifie validation fonctionnelle de la feature :** vérifier le comportement dans un environnement réel à partir de la pull request en brouillon et du plan de test.
- **`In review` signifie revue de code :** rendre la même pull request prête, exécuter toute la CI et examiner l’implémentation avant la fusion.

Choisissez-le lorsque le comportement du produit mérite un contrôle fonctionnel séparé de la revue de code.

### Solo : `solo`

```text
Backlog → In progress → AI testing → In review → Done
```

Solo retire les colonnes séparées `Ready` et `Human testing`. Il conserve la planification, l’implémentation, les pushes, les preuves de test, la CI et les garde-fous de fusion. `In review` devient
l’unique barrière humaine : on y relit la pull request et, lorsque nécessaire, on y teste manuellement la fonctionnalité.

Sélectionnez un preset pendant la création ou l’ajout du harness :

```bash
sf new --project-name my-product --profile full --workflow saasfoundry
sf new --project-name my-product --profile harness --workflow solo
sf update --target-profile harness --workflow solo
```

Changez le preset d’un projet géré existant sur place :

```bash
sf workflow use solo
sf workflow use saasfoundry
```

La commande préserve board, branches et URL du projet, remplace l’ensemble de statuts, régénère leur documentation et tente d’aligner le GitHub Project configuré.

### Workflow personnalisé

La configuration interactive propose **Custom Workflow**. Définissez au moins deux statuts nommés, donnez à chacun une description exploitable par les agents et choisissez sa couleur de board. Vous
pouvez sauvegarder et réutiliser le résultat :

```bash
sf workflow save regulated-team
sf workflow create release-train
sf workflow list
sf workflow show-template regulated-team
sf workflow use regulated-team
```

::: warning Personnalisable ne signifie pas sans garde-fous

Les presets équipe et Solo sont les seuls parcours protégés de bout en bout en v1. Un modèle personnalisé peut enregistrer et synchroniser les étapes du board, mais l'installateur ne génère pas les
documents de statut complets ni des contrôles arbitraires pour de nouveaux noms. L'équipe doit étendre le skill installé avant d'utiliser cette séquence comme contrat de livraison.

:::

## Trois axes indépendants

| Axe               | Contrôle                                                           | Exemples                                   |
| ----------------- | ------------------------------------------------------------------ | ------------------------------------------ |
| Forme du workflow | Preset protégé ou extension avancée active                         | équipe, Solo, personnalisé                 |
| Complexité        | Profondeur d’analyse, de planification et de revue dans les phases | bug, low, medium, complex                  |
| Nature            | Propriété de la livraison et parcours autorisé                     | user-facing, internal, enfant groupé, Epic |

Un ticket complexe en Solo reçoit toujours une analyse approfondie et une revue contradictoire ; il possède simplement une seule barrière humaine sur la pull request au lieu de colonnes séparées pour
le test fonctionnel et la revue de code. Un ticket à faible risque dans le preset équipe traverse toujours les étapes configurées, avec une cérémonie plus légère.

La nature ajoute des exceptions protégées. Un enfant `nature:bundled-pr` n’a pas de pull request : son commit atomique est livré dans celle de son parent. Un Epic n’a ni branche ni pull request ; son
état est dérivé de ses enfants natifs.

## Cycle de vie de la pull request

Pour le preset équipe :

1. committer et pousser avant `AI testing` : le garde-fou des commits poussés refuse un ticket dont des fichiers suivis ne sont pas commités ou dont `origin` n'a pas les commits, et nomme la commande
   à lancer ;
2. publier le plan et le rapport de test en commentaires du ticket, commençant par les titres `## Test plan` et `## Test report` ;
3. créer ou réutiliser une **pull request en brouillon** avant `Human testing`, et rendre vertes sur son commit de tête les statuts de CI locale du projet : le garde-fou de CI locale refuse sinon le
   passage en `Human testing` (voir plus bas) ;
4. laisser le développeur effectuer la validation fonctionnelle de la feature ;
5. après approbation et tests de non-régression, le développeur rend la même PR prête (jamais l'agent sur ce parcours) ;
6. entrer dans `In review` pour la revue de code et la CI complète ;
7. attendre que le développeur fusionne ;
8. vérifier la fusion avant `Done`.

```bash
WORKFLOW=.claude/skills/sf-workflow/workflow-cli.sh

$WORKFLOW create-pr 42 --draft      # during AI testing at the latest
# the developer clicks Ready for review; the review listener moves the ticket to In review
# without the listener, once the PR is out of draft:
$WORKFLOW update-status 42 "In review"
# developer merges
$WORKFLOW update-status 42 Done
```

L'écouteur de revue vient avec GitHub Projects. Avec Jira, il n'est [installé que si vous le demandez](/fr/skills/tool-skills#les-pull-requests-qui-deplacent-les-tickets).

Sans `Human testing` (preset Solo, ou ticket `nature:internal`), l'agent ouvre aussi la PR en brouillon pendant `AI testing`, puis la rend prête lui-même avec `ready-pr` à la fin d'`AI testing` :
`In review` est alors la barrière humaine.

### Deux garde-fous aux bords d'`AI testing`

`update-status` vérifie deux points qui n'étaient jusqu'ici que des consignes :

- **`→ AI testing` exige un travail poussé.** Le garde-fou ne lit que git : il vaut donc pour tous les outils de workflow. Il inspecte le checkout qui porte le travail : la branche du ticket, la
  branche du parent de livraison pour un enfant bundled, une branche nommée par l'hôte (`worktree-agent-<id>`) comparée à l'unique branche du ticket sur `origin`, ou, depuis le checkout principal ou
  un checkout sur la branche d'un autre ticket, le worktree de la branche du ticket. Sont refusés : des modifications suivies (indexées ou non), une branche absente d'`origin`, un commit qu'il n'a
  pas, une branche qu'il a dépassée, un `origin` injoignable et un HEAD détaché ; le message nomme la commande de commit, de push ou de `git pull --rebase`. Les fichiers non suivis ne font qu'avertir.
  La même vérification couvre le retour de `Human testing` vers `AI testing` après un correctif.
- **`→ Human testing` exige une CI locale verte.** Quand le code est sur GitHub (quel que soit l'outil qui tient les tickets), le garde-fou lit le commit de tête de la pull request en brouillon qu'il
  vient d'identifier, depuis n'importe quel checkout, et exige que les statuts de CI locale du projet y soient verts. Ils viennent de `workflow.localCi.requiredStatuses` quand il est enregistré
  (`sf workflow set-local-ci`), sinon de `local-<job>` pour chaque job de `.molten/project.json` quand il publie vers GitHub, sinon du statut `AI testing / Local CI` que l'agent publie avec
  `workflow-cli.sh ai-status <ticket> "Local CI" success` une fois la suite du projet verte. Le refus nomme la source et la commande à lancer (`molten ci run <branche>`, ou la suite puis l'appel
  `ai-status`). `workflow-cli.sh local-ci-gate <ticket>` lance la même vérification seule. Un projet sans CI locale l'enregistre avec `sf workflow set-local-ci --none`.

Une liste enregistrée est figée : un job ajouté ensuite à `.molten/project.json` n'est exigé qu'une fois la liste enregistrée de nouveau, ou effacée avec `sf workflow set-local-ci --clear` pour suivre
le pipeline. `sf workflow show` et `sf status` affichent la liste effective et sa provenance.

**Les suites complètes passent par une file.** Plusieurs agents délégués dans un même clone lancent leurs suites complètes par `sf ci queue run` : au plus `modules.harness.tests.maxConcurrentFullRuns`
à la fois (un par défaut), la validation locale lourde d'abord, et une exécution verte sur le même arbre propre est réutilisée au lieu d'être relancée. La file est faite de fichiers simples dans le
répertoire Git du clone, et le hook de garde refuse à un agent délégué une exécution complète lancée hors de la file, en nommant la forme avec file ; voir [`sf ci`](../cli/sf-ci.md).

**L'endroit où tourne chaque sorte de travail de CI est déclaré.** `ci.placement` dans `.saasfoundry.json` dit, pour les tests de l'agent, la vérification « PR prête », les suites de nuit et les
builds de release, s'ils tournent sur GitHub, sur cet ordinateur ou sur une machine que vous prêtez (`ci.resources`). Un projet qui n'enregistre rien tourne comme avant ; `sf ci placement` montre où
tourne chaque sorte et pourquoi, et `sf ci policy set fixed <resource>` le change une fois le résultat validé par vous. Voir [`sf ci`](../cli/sf-ci.md#placement).

## Le garde-fou de maquette UI

Un ticket qui modifie l'interface utilisateur est validé sur une maquette avant que son travail visuel n'arrive à votre revue : vous voyez d'abord le rendu, pas dans les captures d'une pull request
terminée. Trois éléments portent ce garde-fou, avec GitHub Projects ou [Jira](/fr/skills/tool-skills#la-maquette-d-un-ticket) comme outil de workflow.

- **Le marqueur `ui`.** La session pose le label `ui` sur un ticket à sa création (`create-ticket … --ui`, `create-subtask … --ui`) ou plus tard avec `set-ui <ticket>`, et `clear-ui <ticket>` le
  retire. Ce label n'est pas un label de nature et ne vous est pas réservé : la session le pose, `sf new` le provisionne, et `set-ui` le crée quand le dépôt ne l'a pas.
- **L'enregistrement de validation.** Une fois la maquette approuvée par vous, la session consigne le lien ou le chemin de la maquette, la date et la personne qui l'a approuvée. Quand vous avez fourni
  vous-même les visuels (votre propre maquette, ou une capture exacte de la cible), elle consigne cela et ce que vous avez fourni, et aucune maquette n'est produite. L'enregistrement est un
  commentaire du ticket, écrit par `record-ui-validation` et relu par `get-ui-validation`. Avec Jira, c'est une propriété du ticket, et le commentaire ne fait que la montrer.
- **Le garde-fou.** `update-status` refuse un ticket `ui` sans enregistrement complet sur le chemin de votre revue : `→ In review` avec le preset Solo, `→ Human testing` (et `→ In review` pour un
  ticket qui saute Human testing) avec le preset Équipe. Le refus nomme la commande `record-ui-validation` à lancer, et il vient avant les garde-fous de la pull request. Un ticket sans le marqueur
  passe exactement comme avant.

```bash
WORKFLOW=.claude/skills/sf-workflow/workflow-cli.sh

# marquer un nouveau ticket, ou un ticket existant (clear-ui retire le marqueur)
$WORKFLOW create-ticket story "Refondre l'écran de connexion" --complexity medium --ui
$WORKFLOW set-ui 42

# consigner l'approbation d'une maquette, ou les visuels que vous avez fournis (l'un des deux)
$WORKFLOW record-ui-validation 42 --mockup docs/mockups/login.html --approved-by "Ada Lovelace" --date 2026-11-23
$WORKFLOW record-ui-validation 42 --supplied "une capture exacte de la cible, login-target.png"

# relire l'enregistrement que lit le garde-fou
$WORKFLOW get-ui-validation 42
```

`--date` vaut la date du jour par défaut. `get-ui-validation` affiche l'enregistrement complet le plus récent sur une seule ligne de JSON, et rien quand il n'y en a pas. Un commentaire qui ne fait que
citer le marqueur, ou auquel manque un champ (la maquette, l'approbateur et la date ; ou ce qui a été fourni et la date), n'est pas un enregistrement.

Le garde-fou refuse aussi le passage quand il ne peut pas lire les labels du ticket, ou l'enregistrement d'un ticket qui porte le marqueur (un `gh` hors ligne, un jeton expiré) : une lecture en échec
n'est jamais prise pour un ticket sans marqueur, ni pour un ticket sans enregistrement. Rien ne change sur le board : relancez le passage dès que le ticket est lisible. Les garde-fous SRS, de
complexité et de nature laissent toujours passer une lecture des labels en échec. Un outil de workflow qui n'a pas les commandes du marqueur et de l'enregistrement (Linear, Notion) les refuse avec le
code de sortie `2`.

Le refus est levé par `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1`, une [échappatoire](#echappatoires) qui vous revient, annoncée et consignée sur le ticket comme les autres. Le hook de garde refuse l'agent
qui l'active.

### Comment un agent travaille un ticket `ui`

Le skill de workflow donne à tout agent de code (Claude Code, Codex, Kimi Code ou un autre) les mêmes instructions pour un ticket `ui`. Elles nomment des capacités, jamais l'outil d'un seul hôte :

- **Les skills de design.** L'agent charge les skills de design et d'UX que son hôte propose avant de dessiner quoi que ce soit, et travaille en professionnel de l'UI/UX, avec les design tokens et les
  composants du projet.
- **Une courte checklist.** `ui-checklist.md` est livrée à côté du `SKILL.md` du skill : hiérarchie ; espacements et design tokens ; états (vide, chargement, erreur, désactivé) ; accessibilité
  (contraste, clavier, focus, libellés) ; texte.
- **Un fichier HTML comme maquette.** Le socle est un seul fichier HTML autonome : CSS en ligne, aucune étape de build, et il s'ouvre dans n'importe quel navigateur. Il est conservé avec les preuves
  du ticket (commité sur la branche du ticket, dans `docs/mockups/` sauf si votre `AGENTS.md` nomme un autre dossier), et son chemin ou son lien va dans `record-ui-validation`. Une surface plus riche
  que l'hôte propose, comme un artefact Claude ou un cadre Figma, peut s'y ajouter, jamais s'y substituer.
- **Vous le voyez d'abord.** La maquette vous est montrée avant l'implémentation visuelle. La spécification, le modèle, les données et les tests peuvent démarrer entre-temps ; seule la partie visuelle
  attend votre accord. Quand vous fournissez vous-même les visuels, la session le consigne avec `record-ui-validation --supplied` et aucune maquette n'est produite.
- **Un agent délégué attend votre accord.** Le brief d'un ticket `ui` délégué dit de tenir la partie visuelle jusqu'à ce que la session relaie votre accord, et de suivre la maquette validée. C'est la
  session qui vous montre la maquette et consigne votre approbation ; un agent ne consigne jamais une approbation que vous n'avez pas donnée.

Où votre projet montre une maquette (par exemple le panneau navigateur de votre terminal) et quels design tokens il utilise, c'est à vous de l'indiquer, dans votre propre `AGENTS.md` et hors de sa
région générée. La région générée renvoie les agents à cet endroit ; sans indication, l'agent vous donne le chemin du fichier de maquette à ouvrir dans un navigateur.

## Le premier ticket

Créez les tickets avec le CLI : ils arrivent sur le tableau en Backlog, avec leur type et leur étiquette de complexité :

```bash
.claude/skills/sf-workflow/workflow-cli.sh create-ticket task "Bootstrap the repository" --complexity low
```

Un dépôt sans aucun commit n'a ni branche de travail d'où partir, ni pull request à fusionner. Pour ce premier ticket seulement, `bootstrap` fait quatre choses :

- il commite l'installation comme commit racine de la branche principale ;
- il crée et pousse la branche de travail ;
- il consigne la raison sur le ticket ;
- il ferme le ticket.

```bash
.claude/skills/sf-workflow/workflow-cli.sh bootstrap 1
```

Le garde-fou de Done accepte ce ticket parce que l'unique commit racine du dépôt le nomme. Tous les tickets suivants exigent une pull request fusionnée, sans aucune variable de contournement.

Un projet que `sf new` vient de générer avec un workflow est dans cet état : `sf new` ne fait pas de commit racine à votre place, pour que `bootstrap` puisse faire le sien. Voir
[Ce que `sf new` versionne](/fr/cli/sf-new#ce-que-sf-new-versionne).

## Le ticket d'abord

Aucune ligne de code n'est écrite avant que son ticket existe : le numéro du ticket nomme la branche (`workflow.branchNaming`) et chaque commit (`<type>(#<N>): …`). Quand l'outil de tickets ou le
dépôt distant est injoignable (un jeton `gh` expiré, pas de réseau), l'agent s'arrête, vous signale le blocage avec la commande en échec, et vous propose des solutions temporaires parmi lesquelles
vous choisissez. Il ne choisit pas seul un contournement : un agent qui l'a fait a committé 19 correctifs en `fix(#TBD): …` sur des branches locales sans numéro, sans rien pousser, et personne n'a vu
ce travail pendant deux jours (#1232). La région générée d'`AGENTS.md` et le document du statut In progress le disent.

Un projet généré avec sa pile applicative l'impose aussi dans ses hooks git :

- `commit-msg` : commitlint refuse une référence de ticket qui n'est pas un numéro (`#TBD`, `#XXX`). Il n'y a pas d'échappatoire : reformulez le sujet une fois le ticket créé.
- `pre-commit` et `pre-push` : `.husky/workflow-branch-guard.mjs` refuse une branche que le workflow ne nomme pas. Il accepte les motifs de `workflow.branchNaming`, `rc-*`, et les branches principale,
  de travail, cible des pull requests et de release. Un HEAD détaché (chaque étape d'un rebase) et une branche nommée par l'hôte (`worktree-agent-<id>`, le worktree isolé de Claude Code) committent
  librement ; c'est le push qui est contrôlé, et un tel agent pousse vers la branche de son ticket avec `git push origin HEAD:<branche du ticket>`. Un projet sans bloc `workflow` n'est pas contrôlé.

Un projet installé avec le seul harness n'a pas de hooks git de SaaSFoundryAI : ce sont les instructions qui portent la règle.

Un projet dont les tickets ont des clés au lieu de numéros d'issue (`PROJ-12`) le déclare avec `sf workflow set-ticket-key PROJ`. Ses branches s'écrivent `feature/PROJ-12-…` et ses commits
`feat(PROJ-12): …`, sans `#`, et les mêmes hooks les contrôlent. Voir [Clés de ticket](/fr/cli/sf-workflow#cles-de-ticket).

## Commandes de statut et de configuration

```bash
sf workflow show
sf workflow validate
sf workflow set-working-branch develop
sf workflow set-local-ci --from-molten
sf workflow set-ai-rules

.claude/skills/sf-workflow/workflow-cli.sh status 42
.claude/skills/sf-workflow/workflow-cli.sh update-status 42 "AI testing"
```

Ne modifiez jamais le board directement pour contourner une transition refusée. Ce refus prouve qu’une condition d’entrée, une condition de sortie ou une preuve externe manque.

En v1, `sf workflow validate` contrôle uniquement les champs locaux du manifeste. Il ne compare pas les options du board distant : inspectez séparément le board configuré après toute modification des
statuts.

Les scripts du workflow et du board ne colorent leurs messages que lorsqu’ils écrivent dans un terminal, stdout et stderr vérifiés séparément : un outil qui les lance et lit leur sortie reçoit du
texte brut. Donnez à `NO_COLOR` une valeur non vide ([no-color.org](https://no-color.org)) pour supprimer la couleur dans un terminal aussi.

## Contrat du manifeste

```json
{
  "workflow": {
    "template": "SaaSFoundry AI Workflow",
    "tool": "github-projects",
    "projectUrl": "https://github.com/orgs/acme/projects/1",
    "workingBranch": "develop",
    "prTargetBranch": "develop",
    "requireCodeReview": true,
    "statuses": [
      { "name": "Backlog", "color": "GRAY" },
      { "name": "Ready", "color": "YELLOW" },
      { "name": "In progress", "color": "BLUE" },
      { "name": "AI testing", "color": "PURPLE" },
      { "name": "Human testing", "color": "ORANGE" },
      { "name": "In review", "color": "PINK" },
      { "name": "Done", "color": "GREEN" }
    ]
  }
}
```

Le manifeste est la source de vérité. Les noms de statuts, de branches et les cibles de pull request ne sont jamais déduits des exemples de documentation.

### Réglages des lignes

Un projet qui travaille sur des lignes de release, de milestone ou de stream choisit une fois pour toutes leur comportement, et les outils qui agissent sur les lignes (la CLI, les agents, MoltenTerm)
suivent ce choix. Le manifeste ne contient que les **réglages, jamais les lignes** : chaque branche de ligne porte sa propre copie du manifeste, donc une release, une milestone ou un stream qui y
serait consigné ferait diverger les copies. Les lignes elles-mêmes se lisent dans les branches du dépôt. MoltenTerm lit ces clés et ne les écrit jamais.

| Clé                               | Valeurs                                     | Défaut si la clé est absente | Ce qu’elle règle                                                                                                                                                   |
| --------------------------------- | ------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workflow.lines.sync`             | `rebase`, `merge`                           | `rebase`                     | Comment une ligne est mise à jour sur la ligne qui la précède                                                                                                      |
| `workflow.lines.land`             | `merge`, `rebase`                           | `merge`                      | Comment une ligne de milestone atterrit sur la branche de travail : un commit de merge après un dernier rebase (`merge`), ou un rebase pour un historique linéaire |
| `workflow.lines.streams`          | une liste de `{ name, label, milestones? }` | aucun                        | Les streams de travail du projet                                                                                                                                   |
| `workflow.branchNaming.milestone` | un motif avec un seul `{version}`           | `milestone/{version}`        | La branche d’une ligne de milestone                                                                                                                                |
| `workflow.branchNaming.stream`    | un motif avec un seul `{name}`              | `stream/{name}`              | La branche d’une ligne de stream                                                                                                                                   |

```json
{
  "workflow": {
    "branchNaming": { "milestone": "milestone/{version}", "stream": "stream/{name}" },
    "lines": {
      "sync": "rebase",
      "land": "merge",
      "streams": [{ "name": "skylode", "label": "stream:skylode", "milestones": ["Skylode 1", "Skylode 2"] }]
    }
  }
}
```

- **Une clé absente vaut son défaut.** Un manifeste sans ces clés se lit avec les défauts ci-dessus, et `sf new` comme les presets ne les écrivent pas : le tableau est le contrat que chaque outil
  applique. Les ajouter ne demande aucune migration.
- **`workflow.branchNaming.release` ne change pas :** une ligne de release reste `rc-{version}`. Un motif contient son unique espace réservé, aucun autre, et aucun blanc.
- **Un stream** a un `name`, un `label` et, en option, des `milestones`. Le `name` est le `{name}` de sa branche et doit être sûr dans une référence git comme dans une étiquette : lettres minuscules
  et chiffres, reliés par un seul `.`, `_` ou `-` (`skylode`, `platform-2`), et unique dans la liste. Le `label` est le label que portent les tickets du stream dans l’outil de tickets
  (`stream:skylode`) : `base-branch` le compare à celui d’un ticket, et `sf workflow line create --stream` le crée. `milestones` liste les **titres** des milestones de la forge que le stream possède,
  écrits comme la forge les orthographie : les milestones d’un stream sont des titres libres (`Skylode 1`), pas des versions.
- **Les pull requests de ticket vers une ligne** gardent la méthode de merge du projet : `sync` et `land` régissent les lignes, pas les tickets.
- **Une valeur invalide.** Le schéma refuse un `sync` ou un `land` inconnu, un motif sans son unique espace réservé et un stream mal formé. La CLI n’exécute pas le schéma quand elle lit le manifeste :
  une valeur écrite à la main qui ne tient pas est lue comme son défaut, et `sf workflow validate` la signale.

Les mêmes clés, avec les extraits `jq` qui les lisent, figurent dans la page du schéma du manifeste que le harness installe dans `.claude/docs/manifest-schema.md`.

### Trouver les lignes

`sf workflow line list` trouve les lignes du projet et l’ordre dans lequel elles sortent. Le manifeste contient les réglages ci-dessus ; les branches du dépôt et les milestones de l’outil de tickets
contiennent les lignes ; l’ordre n’est jamais stocké, il est relu dans les milestones à chaque fois. Un seul résolveur répond à la CLI, aux garde-fous et à MoltenTerm : aucun ne le redéduit.

| Ligne       | Sa branche                                                | C’est une ligne quand                                                                                                        |
| ----------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `release`   | `rc-{version}` (`workflow.branchNaming.release`)          | sa version est le titre d’une milestone ouverte ; un projet n’a qu’une ligne de release à la fois                            |
| `working`   | la branche de travail (`workflow.workingBranch`)          | toujours, même avant que la branche existe ; elle porte la milestone active, la première milestone ouverte sans ligne propre |
| `milestone` | `milestone/{version}` (`workflow.branchNaming.milestone`) | sa version est le titre d’une milestone ouverte, et aucune autre branche n’est la ligne de cette version                     |
| `stream`    | `stream/{name}` (`workflow.branchNaming.stream`)          | le stream est déclaré dans `workflow.lines.streams` et sa branche existe                                                     |

Une branche qui correspond à l’un de ces motifs sans être une ligne est **orpheline** (`stray`), et le rapport dit pourquoi au lieu de deviner.

**Une ligne par version.** Une version a une seule ligne, et quand le dépôt dit deux choses à la fois, le rapport les nomme et n’en choisit aucune :

- La branche de release d’une version l’emporte sur sa branche de milestone : `milestone/1.6.0` à côté de `rc-1.6.0` est orpheline (`version-taken`).
- Deux branches de release, ou deux branches de milestone qui nomment une même version (`milestone/1.7.0` et `milestone/v1.7.0`), ne sont aucune ligne : `release-line-conflict` et
  `milestone-line-conflict` nomment les deux, et elles n’ont pas de place dans l’ordre.
- Deux milestones ouvertes d’une même version ne représentent rien : la version n’a pas de ligne, n’est jamais la milestone de travail, et les branches qui la nomment sont orphelines
  (`milestone-duplicate`). Une milestone ouverte et une fermée donnent un avertissement : l’ouverte représente la version.
- Une milestone qu’un stream possède est hors du train de releases : une branche de release ou de milestone qui la nomme est orpheline (`stream-milestone`), et la milestone n’est jamais celle de
  travail.

**L’ordre.** La ligne de release vient en premier, puis la branche de travail, puis les lignes de milestone, puis les streams, qui sont hors du train de releases (leur `order` vaut `null`). Les
milestones sont ordonnées par date d’échéance, la plus proche d’abord et celles sans date en dernier, puis par version (une préversion avant sa release). Quand les échéances et les versions se
contredisent, les lignes suivent les échéances et le rapport le dit (`order-disagreement`) : corrigez l’échéance sur la forge. Une ligne du mauvais côté de la branche de travail est signalée aussi
(`line-out-of-order`) : une ligne de milestone dont la milestone précède celle de travail mais qui est listée après elle, ou la ligne de release dont la milestone la suit mais qui est listée avant.

**Sans les milestones.** `--no-network` n’interroge pas l’outil de tickets. Un outil sans liste de milestones, ou un appel qui échoue, ne peut pas répondre non plus. Les lignes sont alors déduites des
noms de branches, ordonnées par version, et aucune n’est confirmée : chaque ligne porte `"confirmed": false` et `sources.milestones` dit pourquoi (`offline`, `unsupported` ou `failed`). MoltenTerm
applique le même repli quand aucune CLI n’est installée. Deux branches de release sont alors un avertissement et non une erreur : l’une peut être une release livrée dont personne n’a supprimé la
branche.

**Ce qu’elle demande à l’outil de tickets.** Les milestones ouvertes d’abord, et les fermées seulement quand une branche nomme une version qui n’a pas de milestone ouverte : c’est ainsi qu’on
distingue une release livrée d’une branche sans milestone du tout, et la liste des fermées d’un dépôt ancien est la longue. Il s’ensuit qu’une milestone ouverte et une fermée d’une même version ne
sont signalées que si une branche a eu besoin des fermées. Chaque appel est borné par `--timeout` (15 secondes par défaut, 600 au plus) : un appel qui n’a pas fini est `failed`, avec le temps qu’on
lui a donné et l’option qui en donne plus. Un outil qui interroge à intervalle le fait avec `--no-network` et confirme avec le réseau quand une personne le demande.

```bash
sf workflow line list                 # un tableau, puis les problèmes avec quoi faire pour chacun
sf workflow line list --json          # le rapport, pour un outil : schemas/lines.schema.json
sf workflow line list --no-network    # déduire les lignes des noms de branches, ne rien demander
sf workflow line list --fetch         # lancer d’abord `git fetch --prune origin` (jamais fait autrement)
sf workflow line list --timeout 60    # donner 60 secondes à chaque appel de l’outil de tickets au lieu de 15
```

`--fetch` joint le réseau et `--no-network` l’interdit : les deux ensemble sont refusés. Pour le reste, la commande ne fait que lire : elle ne change ni branche, ni milestone, ni manifeste. Le tableau
remplace par `?` tout caractère de contrôle d’une branche, d’un titre ou d’un message (séquences d’échappement, sauts de ligne, caractères qui réordonnent le texte), pour qu’un nom venu du dépôt ne
puisse pas réécrire le terminal ; le JSON porte les noms tels quels.

**Le rapport.** `--json` imprime le rapport que décrit `schemas/lines.schema.json`, avec `schemaVersion` 1. Un champ n’est jamais renommé ni retiré sans nouveau `schemaVersion` ; un test garde le
schéma et le code égaux. `ahead` et `behind` sont les commits qu’une ligne a en plus de la ligne qui la précède et ceux qui lui manquent, comptés par contenu (ci-dessous) ; ils valent `null` quand on
ne peut pas le dire.

| Objet            | Champs                                                                                                     | Notes                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `report`         | `schemaVersion`, `workingBranch`, `sources`, `lines`, `issues`                                             | `lines` suit l’ordre de release, `issues` met les erreurs d’abord, puis les avertissements, puis les informations      |
| `sources`        | `branches`, `milestones`                                                                                   | `branches.remote` vaut `origin`, ou `null` si le dépôt n’en a pas ; `milestones` vaut `read` ou la raison du contraire |
| `line`           | `kind`, `branch`, `where`, `order`, `confirmed`, `milestone`, `stream`, `ahead`, `behind`                  | `where` vaut `local`, `origin` ou les deux, et reste vide pour une branche de travail qui n’existe encore nulle part   |
| `line.milestone` | `title`, `version`, `dueOn`                                                                                | `dueOn` est la date UTC `AAAA-MM-JJ`, ou `null` ; `version` n’a pas de `v` initial                                     |
| `line.stream`    | `name`, `label`, `milestones`                                                                              | le stream déclaré d’une ligne de stream, `null` pour les autres lignes                                                 |
| `issue`          | `code`, `severity`, `message`, `remediation`, `branches`, `milestones`, `byDueDate`, `byVersion`, `reason` | `remediation` dit quoi faire ; `byDueDate` et `byVersion` ne sont renseignés que par `order-disagreement`              |

**L’écart d’une ligne avec la ligne qui la précède.** `ahead` et `behind` lisent l’historique par contenu, comme le fait `workflow-cli.sh content-behind` : un rebase donne à un commit un nouvel
identifiant et un squash atterrit en un seul commit neuf, donc comparer les identifiants lirait du travail rebasé comme manquant. `behind` est le nombre de commits hors fusion de la ligne qui précède
dont le patch n’est pas sur la ligne, `ahead` l’inverse, comptés par un seul appel `git rev-list --left-right --count --cherry-pick --no-merges` pour chaque paire de lignes. La ligne qui précède une
ligne est celle au-dessus d’elle dans l’ordre ; un stream, qui est hors du train de releases, se mesure à la branche de travail. Une ligne est lue comme `origin` l’a, à la date du dernier fetch
(`--fetch` récupère d’abord ce que d’autres ont poussé), et comme ce clone l’a quand elle n’est qu’ici. Rien n’est récupéré, et `--no-network` les compte tout de même : git est local. Les deux valent
`null` pour la première ligne, pour une branche qui n’existe encore nulle part, quand git ne peut pas répondre, et dans un clone superficiel, dont l’historique tronqué fausserait chaque compte.
[`sf status`](/fr/cli/sf-status#lignes) montre les mêmes écarts.

**Les problèmes.** Chaque problème a un code, une sévérité et une remédiation.

| Code                          | Sévérité                                          | Quand                                                                                                                                            |
| ----------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `milestone-duplicate-version` | `error` (`warning` quand les autres sont fermées) | deux milestones ouvertes portent la même version : aucune ne la représente et la version n’a pas de ligne ; une jumelle fermée laisse l’ouverte  |
| `release-line-conflict`       | `error` (`warning` sans les milestones)           | deux branches de release sont ouvertes en même temps : aucune n’est la ligne de release                                                          |
| `pattern-overlap`             | `error`                                           | une branche correspond à deux des motifs release, milestone et stream : elle n’est aucune des deux                                               |
| `milestone-line-conflict`     | `warning`                                         | deux branches de milestone nomment une même version (`milestone/1.7.0` et `milestone/v1.7.0`) : aucune n’est une ligne                           |
| `stray-branch`                | `warning`                                         | une branche correspond à un motif sans être une ligne ; sa `reason` dit pourquoi                                                                 |
| `order-disagreement`          | `warning`                                         | les échéances et les versions ordonnent différemment les milestones ouvertes                                                                     |
| `line-out-of-order`           | `warning`                                         | une ligne est du mauvais côté de la branche de travail : une ligne de milestone avant la milestone de travail, ou la ligne de release après elle |
| `milestones-unavailable`      | `warning`                                         | les milestones n’ont pas été lues ; sa `reason` vaut `offline`, `unsupported` ou `failed`                                                        |
| `fetch-failed`                | `warning`                                         | `--fetch` n’a pas pu récupérer `origin` : les branches sont celles que le clone avait déjà                                                       |
| `setting-invalid`             | `warning`                                         | un réglage de lignes du manifeste ne tient pas et est lu comme son défaut ; sa `reason` est le chemin du réglage                                 |
| `milestone-without-due-date`  | `info`                                            | une milestone ouverte n’a pas d’échéance : elle se classe après celles qui en ont (dit aussi pour une seule)                                     |
| `stream-branch-missing`       | `info`                                            | un stream déclaré n’a pas encore de branche                                                                                                      |
| `no-remote`                   | `info`                                            | le dépôt n’a pas d’`origin` : seules ses branches locales sont lues                                                                              |

La `reason` d’un `stray-branch` vaut `milestone-missing` (aucune milestone n’a la version de la branche), `milestone-closed` (cette milestone est fermée : la release est sortie), `milestone-duplicate`
(deux milestones ouvertes ont cette version), `not-a-version` (la branche porte un autre nom, comme `milestone/next`), `stream-milestone` (un stream possède cette milestone), `stream-undeclared`
(aucun stream n’est déclaré sous ce nom) ou `version-taken` (la branche de release de cette version en est la ligne).

**Codes de sortie.** Un appelant lit le statut avant le rapport.

| Code | Sens                                                                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Les lignes ont été résolues, avertissements et informations compris                                                                                       |
| `2`  | Le rapport contient un problème `error`. Il est tout de même imprimé en entier, car l’appelant a besoin des lignes pour agir sur l’erreur                 |
| `1`  | Les lignes n’ont pas pu être lues (pas un dépôt git, un échec qui n’est aucun des problèmes ci-dessus), ou la commande est mal utilisée ; rien sur stdout |

### La porte de la milestone

Une milestone rapporte où en est une release et ne refuse rien : c’est toujours vrai de `milestone readiness`, qui demande un accusé de réception pour continuer sur une milestone incomplète. Un seul
contrôle fait exception, et seulement pour une ligne liée à une milestone : son gel et sa release attendent que la milestone ne contienne plus aucun ticket ouvert. `sf workflow line gate` le pose, et
un accusé de réception ne le franchit jamais : un ticket est déplacé, annulé ou terminé.

```bash
sf workflow line gate freeze 1.6.0 --ticket 1436      # avant de couper la branche de release de 1.6.0
sf workflow line gate release rc-1.6.0 --ticket 1436  # avant que cette branche de release parte en release
sf workflow line gate freeze                          # la milestone active de la branche de travail
sf workflow line gate release --json                  # la ligne de release ; le verdict en JSON, pour un outil
```

| Argument            | Sens                                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `freeze`, `release` | Ce qui va arriver à la ligne : sa branche de release va être coupée, ou va partir en release                                                                                                             |
| `<version>`         | `freeze` seulement : la version, avec ou sans `v` initial. La version de la milestone active de la branche de travail à défaut                                                                           |
| `<branche>`         | `release` seulement : la branche de release, telle que `workflow.branchNaming.release` l’écrit. La ligne de release à défaut ; la commande est refusée quand aucune ligne de release n’est ouverte       |
| `--ticket <id>`     | Le ticket de release. Il est ouvert pendant que sa propre ligne part en release : ni lui ni les tickets qui le portent (son Epic, en remontant les parents) ne comptent, quand la milestone les contient |
| `--json`            | Le verdict en JSON (`schemaVersion` 1, `schemas/line-gate.schema.json`) au lieu d’un texte                                                                                                               |
| `--timeout <s>`     | Secondes dont chaque appel à l’outil de tickets dispose, de 1 à 600 (15 par défaut), comme pour `line list`                                                                                              |

**Comment elle décide.** Elle demande une fois à l’outil de tickets les milestones ouvertes, prend celle qui porte le titre de la version, et ne demande les tickets ouverts que de cette milestone.
Elle ne modifie rien.

| Raison                    | Verdict   | Quand                                                                                                                                                                                                               |
| ------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-milestones`           | `pass`    | l’outil de tickets n’a pas de milestones, ou le projet n’a pas de skill de workflow : rien à attendre                                                                                                               |
| `no-milestone`            | `pass`    | aucune milestone ouverte ne porte le titre de la version (une release livrée en a une fermée), ou la branche de travail n’a pas de milestone active : la ligne n’est liée à aucune milestone                        |
| `milestone-clear`         | `pass`    | la milestone ne contient aucun ticket ouvert, le ticket de release et ce qui le porte mis à part (`excluded` les nomme)                                                                                             |
| `open-tickets`            | `refused` | la milestone contient encore des tickets ouverts : ils sont listés, avec quoi en faire                                                                                                                              |
| `milestone-duplicate`     | `refused` | deux milestones ouvertes portent le titre de la version : on ne peut pas dire laquelle part                                                                                                                         |
| `milestones-unreadable`   | `unknown` | les milestones n’ont pas pu être lues : un appel en échec, un appel sans réponse dans `--timeout`, une réponse qui n’est pas ce que l’adaptateur promet, un adaptateur qui ne peut pas dire ce qu’il implémente     |
| `open-tickets-unreadable` | `unknown` | les tickets ouverts n’ont pas pu être lus, ou la liste est incomplète : l’index de recherche de GitHub ou de Jira a du retard sur une milestone, et une liste plus courte que le compte de la milestone est refusée |
| `lines-unreadable`        | `unknown` | aucune version ni branche n’a été nommée et git ne peut pas être lu pour trouver la ligne                                                                                                                           |

Un projet qui a des milestones et une porte qui ne peut pas trancher est refusé, jamais accepté : ne pas savoir, c’est refuser. Un projet sans milestone à attendre passe.

**Trois issues.** Chaque ticket ouvert est listé avec son identifiant, son titre et son URL, et la porte dit ce qu’on peut en faire :

- **Le déplacer** vers la milestone suivante dans l’ordre des releases, ou vers une autre s’il n’y en a pas : `sf workflow line move <ticket> <milestone>` pose la milestone et emmène le travail du
  ticket vers la ligne de cette milestone ([Déplacer un ticket vers une autre ligne](#deplacer-un-ticket-vers-une-autre-ligne)) ; `workflow-cli.sh milestone assign <ticket> <milestone>` ne change que
  la milestone.
- **L’annuler** dans l’outil de tickets (sur GitHub, le fermer comme non planifié) : un ticket annulé n’est plus ouvert. Aucune commande n’annule un ticket.
- **Le terminer** : le livrer par le workflow jusqu’à Done.

Relancez ensuite la porte : sa dernière ligne est la commande à lancer.

**Codes de sortie.** Un appelant lit le statut avant le rapport.

| Code | Sens                                                                                                                                                                             |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | La ligne peut continuer (`pass`), aussi pour un projet dont la ligne n’est liée à aucune milestone                                                                               |
| `2`  | Une règle l’a refusée (`refused`) : tickets ouverts, ou deux milestones ouvertes d’une même version. Le verdict est imprimé en entier                                            |
| `1`  | La porte n’a pas pu trancher (`unknown` : le verdict est imprimé), ou la commande est mal utilisée (une version qui n’en est pas une, aucune ligne de release ; rien sur stdout) |

**Où elle s’exécute.** La release est contrôlée mécaniquement : `workflow-cli.sh ready-pr <ticket>` trouve la pull request ouverte du ticket vers la branche de release (de ce dépôt, avec une tête qui
suit le motif des branches de release et un corps qui a une ligne `Closes #<ticket>`, que `--pr` et `--head` restreignent) et lance `sf workflow line gate release <tête> --ticket <ticket>` avant que
l’outil de tickets ne la marque prête. Un refus, une porte qui n’a pas pu trancher et une liste de pull requests illisible l’arrêtent tous avec le code de sortie 2, et la pull request reste en
brouillon. Un ticket qui n’a pas une telle pull request, un outil de tickets sans milestones et les autres commandes de pull request ne sont pas touchés. Un projet qui n’a aucune CLI SaaSFoundryAI à
interroger reçoit un avertissement, avec la commande à lancer à la main, et `ready-pr` continue.

Le gel est lancé par `sf workflow line create --freeze` ([Créer une ligne](#creer-une-ligne)) : elle interroge d’abord cette porte et ne coupe la branche de release qu’une fois qu’elle passe.
`sf workflow line gate freeze <version> --ticket <ticket de release>` reste le moyen de poser la question seule. Le ticket de release est ouvert dans sa propre milestone, et `--ticket` est ce qui
permet à la porte de le mettre à part.

**Ce qui n’est pas contrôlé.** `create-pr` de la pull request de release (il s’exécute après la coupe, un refus viendrait donc trop tard), le bouton « Ready for review » de GitHub, et la fusion : la
protection de branche du forge est hors du périmètre de la porte. Un ticket qui n’est pas un ticket de release n’est jamais interrogé.

**Le verdict.** `--json` imprime le verdict que décrit `schemas/line-gate.schema.json`, avec `schemaVersion` 1 : `action`, `target` (`branch`, `version`), `verdict`, `reason`, `milestone` (`title`,
`version`, ou `null`), `openTickets` (`ticket`, `title`, `url`, `parent`), `excluded`, `waysOut` (`kind` : `move`, `cancel` ou `finish`, et son `instruction`), `detail` et `remediation`. Un champ
n’est jamais renommé ni retiré sans nouveau `schemaVersion` ; un test garde le schéma et le code égaux. Le texte imprime chaque titre, URL et branche avec ses caractères de contrôle remplacés par `?`
; le JSON les porte tels quels.

### Créer une ligne

`sf workflow line create` coupe une ligne sur origin, la protège et, pour un stream, crée son label et le déclare. `line list` et `line gate` ne font que lire : c’est la commande qui écrit. Une
exécution fait une ligne, sous l’une des trois formes.

```bash
sf workflow line create --milestone 1.8.0                    # milestone/1.8.0, pour une version qui sort après la version active
sf workflow line create --stream skylode                     # stream/skylode, son label stream:skylode et son entrée dans le manifeste
sf workflow line create --stream skylode --label team:sky    # idem, avec le label que portent déjà les tickets du stream
sf workflow line create --freeze --ticket 1437               # rc-<version de la milestone active>, une fois la porte de la milestone passée
sf workflow line create --freeze 1.6.0 --ticket 1437         # idem, pour la version nommée
sf workflow line create --milestone 1.8.0 --dry-run          # lit tout et imprime le plan : rien n’est poussé, protégé, étiqueté ni écrit
```

| Option            | Sens                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--milestone <v>` | Couper la ligne de milestone d’une version, avec ou sans `v` initial                                                                                                 |
| `--stream <nom>`  | Couper la ligne d’un stream : son `name` est le `{name}` de la branche, avec les caractères qu’un nom de stream admet ([Réglages des lignes](#reglages-des-lignes))  |
| `--freeze [<v>]`  | Couper la ligne de release, après [la porte de la milestone](#la-porte-de-la-milestone). La version de la milestone active de la branche de travail à défaut         |
| `--ticket <id>`   | `--freeze` : le ticket de release, ouvert dans sa propre milestone, pour que ni lui ni ce qui le porte n’empêche la porte de passer                                  |
| `--label <label>` | `--stream` : le label que portent les tickets du stream, `stream:<nom>` à défaut. Il est consigné dans le manifeste, et `base-branch` le compare à celui d’un ticket |
| `--dry-run`       | Tout lire, imprimer le plan, ne rien modifier                                                                                                                        |
| `--timeout <s>`   | Secondes dont chaque appel à l’outil de tickets dispose, de 1 à 600 (15 par défaut), comme pour `line list`                                                          |

Une seule des options `--milestone`, `--stream` et `--freeze` est donnée. Il n’y a ni `--json` ni moyen de se passer de la protection pour l’instant : ce sont des suites à venir.

**D’où chaque branche est coupée.** Toujours de ce qu’a origin après un `git fetch --prune origin`, jamais d’une branche locale : la branche est la même quel que soit l’état de ce clone. Aucune
branche locale n’est créée et le checkout ne bouge jamais.

| Ligne       | Sa branche            | Coupée depuis                                                                                     | Refusée (code de sortie 2) quand                                                                                                                                                                                                                                                                                |
| ----------- | --------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `milestone` | `milestone/{version}` | la ligne qui la précède dans l’ordre des releases quand c’en est une, sinon la branche de travail | aucune milestone ouverte ne porte le titre de la version (`milestone-missing` : créez-la d’abord), la milestone est la milestone active ou la précède (`not-after-active`), la version a déjà une ligne de release ou de milestone, un stream possède la milestone, ou la branche existe et n’est pas une ligne |
| `stream`    | `stream/{name}`       | la branche de travail                                                                             | la branche existe et n’est pas une ligne, ou le stream est déclaré avec un autre label que `--label` (`stream-label-mismatch`)                                                                                                                                                                                  |
| `release`   | `rc-{version}`        | la branche de travail                                                                             | [la porte de la milestone](#la-porte-de-la-milestone) refuse (`gate-refused`), ou une autre ligne de release est ouverte (`release-line-open`)                                                                                                                                                                  |

Une ligne qui existe déjà sur origin n’est pas recoupée et n’est pas une erreur : cette étape répond `already`, et ce qui protège la ligne est tout de même vérifié. Les milestones se lisent par
l’outil de tickets : un outil qui n’en liste aucune ne peut pas répondre pour une ligne de milestone, ce qui est le code de sortie 2, et 1 quand les milestones n’ont pas pu être lues (un appel échoué,
un délai dépassé), parce que ne pas savoir n’est pas dire non. Pour un gel, une porte qui ne peut pas trancher est le code de sortie 1, et rien n’est coupé.

**Le plan.** Rien n’est modifié avant que le plan soit imprimé, et `--dry-run` s’arrête là. La commande récupère origin (ce qui ne déplace que les branches de suivi distantes de ce clone), lit les
lignes, les milestones, les branches et, sur GitHub, les rulesets du dépôt, puis imprime : la base et le commit où la branche est coupée, la branche et si elle est nouvelle, ce qui la protège et ce
qui sera écrit, si le jeton est administrateur, et les étapes numérotées. Un refus est imprimé à la place du plan, avec ce qu’il faut faire. Un nom de branche, un titre ou un message du dépôt arrive
au terminal avec ses caractères de contrôle remplacés par `?`, comme pour les autres commandes de ligne.

**Pousser la branche.** La branche est créée en un seul push, `git push --no-verify origin <commit>:refs/heads/<branche> --force-with-lease=refs/heads/<branche>:` : le bail sur une valeur vide fait
refuser le push à origin quand la branche existe déjà, si bien qu’une branche créée entre-temps par quelqu’un n’est jamais écrasée, et l’étape répond `already`. Les hooks côté client sont ignorés
(`--no-verify`) : le commit est un commit qu’origin possède déjà, il n’y a donc aucun travail à leur faire vérifier. Un push peut démarrer les workflows de CI qui s’exécutent sur le nom de la branche,
et le plan le dit.

**Ce qui protège une ligne.** Le forge protège les branches par motif : les rulesets couvrent donc un type de ligne et non une branche, et la prochaine branche de ce motif est couverte dès qu’elle
existe. Ce sont des rulesets de dépôt, et une branche créée avant le ruleset qui la couvre serait ouverte un instant : un gel applique donc la protection d’abord.

| Ligne                                    | Ruleset                                   | Couvre                                              | Règle                                                                                                                                                                             |
| ---------------------------------------- | ----------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| release                                  | `SaaSFoundry lines: release`              | `refs/heads/rc-*` (`workflow.branchNaming.release`) | `non_fast_forward` : aucun force push. Pas `deletion` : la branche de release est supprimée une fois publiée                                                                      |
| milestone et stream, avec `sync: merge`  | `SaaSFoundry lines: milestone and stream` | les motifs de milestone et de stream                | `non_fast_forward` : une ligne dans laquelle on fusionne ne reçoit jamais de force push                                                                                           |
| milestone et stream, avec `sync: rebase` | aucun                                     | -                                                   | Une ligne rebasée est poussée avec un bail : une règle contre les force push l’arrêterait. Un ruleset de ce nom laissé par `sync: merge` est montré puis supprimé, et aucun autre |

Un ruleset à nous qui existe déjà est mis à jour en ajoutant ce qui manque, jamais remplacé : les règles, motifs, exclusions et acteurs de contournement qu’un administrateur a ajoutés restent. La
commande n’ajoute aucun acteur de contournement. Un ruleset d’un autre nom est **étranger** : quand il refuse un force push sur une ligne qui doit en accepter, le plan le nomme, avec son origine, et
rien ne le modifie. La branche de travail est seulement signalée, jamais créée ni modifiée : quand aucun ruleset n’y exige de pull request ou de contrôle, le plan dit qu’elle n’est pas protégée. La
protection de branche classique n’est pas lue, parce que GitHub ne la montre qu’aux administrateurs : une ligne qu’une règle classique protège peut donc être signalée non protégée par un jeton qui
n’en est pas un.

**Qui peut écrire.** La commande lit si le jeton est administrateur du dépôt (`permissions.admin` de `repos/<propriétaire>/<dépôt>` ; le dépôt est nommé explicitement, d’après l’URL d’origin) et le
plan imprime `admin yes`, `no` ou `unknown`. Sans cela, aucun ruleset n’est écrit. Sur un dépôt privé, les rulesets demandent GitHub Pro, Team ou Enterprise, et le 403 d’une offre qui n’en a pas est
rapporté comme tel. Un `origin` qui n’est pas un dépôt GitHub n’est ni lu ni écrit : le plan donne la règle à appliquer à la main, et la commande continue avec un avertissement.

**Quand la protection ne peut pas être appliquée.** La ligne existe, et la commande ne dit pas que c’est terminé : elle sort avec le code 1, imprime ce qui est en place et ce qui ne l’est pas
(`Line create: <branche> is NOT complete`, une ligne par étape), pourquoi, et la commande qu’un administrateur du dépôt lance : un appel `gh api` avec le corps du ruleset, écrit dans un fichier pour
cette exécution seulement. Chaque étape est idempotente : la même commande relancée termine le reste, avec le jeton d’un administrateur, et chaque étape déjà faite répond `already`. Un gel pousse la
ligne de release même quand il n’a pas pu la protéger, et le dit ; il imprime la version gelée dans la commande à relancer, parce qu’une fois la ligne de release ouverte la milestone active est la
suivante. La branche d’une milestone ou d’un stream est poussée d’abord puis protégée, un gel dans l’autre sens.

**Un stream.** Trois choses accompagnent la branche. Le label est créé par l’outil de tickets, avec `workflow-cli.sh label ensure <label>` (GitHub Projects : `github-projects-cli.sh ensure-label` ;
Jira crée un label quand un ticket le reçoit, il n’y a donc rien à créer), et un outil dont l’adaptateur ne peut pas créer de label répond par le code de sortie 2 : le label vous est alors laissé et
la commande avertit. Le stream est ajouté à `workflow.lines.streams` de `.saasfoundry.json` dans **ce checkout**, sous la forme `{ name, label }`, et **jamais commité** : c’est une modification du
projet comme une autre, elle passe donc par une pull request vers la branche de travail. La commande l’imprime. Chaque ligne porte sa propre copie du manifeste : l’entrée atteint une ligne quand sa
branche est mise à jour depuis la branche de travail, et tant qu’elle n’a pas atteint la branche, un ticket n’est pas routé vers le stream. Le fichier est réécrit en JSON simple à deux espaces :
passez-lui le formateur du projet avant de le commiter.

| Code | Sens                                                                                                                                                                                                            |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | La ligne existe sur origin, avec la protection qu’il lui faut, ou c’était un essai à blanc                                                                                                                      |
| `2`  | Une règle l’a refusée et rien n’a été modifié : une version hors d’ordre, une ligne déjà là pour la version, une milestone manquante, une porte qui refuse                                                      |
| `1`  | La commande est mal utilisée, elle n’a pas pu trancher (milestones illisibles, porte inconnue, pas d’`origin`), ou une étape a échoué : le rapport dit ce qui est en place et la même commande termine le reste |

**Qui la lance.** La session ou le développeur. Dans Claude Code la commande demande avant de s’exécuter, `--dry-run` compris, et le hook de garde refuse à un agent délégué toutes les formes sauf
`--dry-run` : un agent qui a besoin d’une ligne dit laquelle et laisse le développeur décider, et peut lire ce qu’elle ferait avec `--dry-run`. La release de ce dépôt ne change pas : la ligne de
release est toujours coupée par la chaîne de release une fois `sf workflow line gate freeze` passée. `sf workflow line create --freeze` est la voie des projets qui coupent eux-mêmes leur branche de
release.

### Garder les lignes à jour

Une ligne est coupée depuis la ligne qui la précède, puis vit sa vie, et prend donc du retard : la branche de travail reçoit des correctifs, la milestone +1 ne les a pas, la milestone +2 n’a ni ces
correctifs ni le nouveau travail de la milestone +1. `sf workflow line sync` ramène chaque ligne sur la ligne qui la précède, **la plus proche d’abord**, pour que la milestone +2 aille sur la nouvelle
milestone +1 et non sur l’ancienne.

```bash
sf workflow line sync                 # imprime le plan, puis ramène chaque ligne sur la ligne qui la précède et la pousse
sf workflow line sync --dry-run       # lit tout et imprime le plan : rien n’est rebasé, fusionné ni poussé
sf workflow line sync --timeout 30    # secondes dont chaque appel à l’outil de tickets et à l’API GitHub dispose, de 1 à 600 (15 par défaut ; 30 au moins pour l’API GitHub), comme pour `line list`
```

`--timeout` borne les appels qui attendent un service : l’outil de tickets, la liste des pull requests ouvertes (`gh pr list`) et les lectures du dépôt et de ses rulesets (`gh api`, jamais moins de 30
secondes). Il ne borne pas git : un fetch ou un push a sa propre borne (deux minutes), et un rebase dix.

| Ligne                             | Ramenée sur                                                                               | Écrite                                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| ligne de release (`rc-{version}`) | -                                                                                         | **Jamais.** Une ligne de release reçoit ses correctifs par des pull requests relues, et rien ne la réécrit                 |
| branche de travail                | -                                                                                         | **Jamais.** Seule une pull request relue la modifie. Le plan dit seulement si les correctifs de la ligne de release y sont |
| lignes de milestone               | la ligne qui la précède dans l’ordre des releases, la branche de travail pour la première | Oui : rebasée ou fusionnée, puis poussée                                                                                   |
| streams                           | la branche de travail                                                                     | Oui : rebasée ou fusionnée, puis poussée                                                                                   |

Une ligne qui contient déjà la ligne qui la précède est laissée telle quelle (`already`), sauf si la ligne qui la précède est réécrite dans la même exécution : la suivante la suit. Une ligne qui
n’existe que dans ce clone est refusée, parce que les lignes sont tenues à jour à partir de ce qu’a origin. Une ligne déjà à jour (`already`) peut pourtant avoir des branches de tickets bâties sur les
commits qu’elle avait **avant** d’être réécrite (une exécution arrêtée après que la ligne a été corrigée à la main) : celles-ci la suivent (`restacked`, ci-dessous).

**La façon dont une ligne est ramenée sur l’autre** est `workflow.lines.sync` ([Réglages des lignes](#reglages-des-lignes)) :

| `sync`            | Ce qui arrive à une ligne                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rebase` (défaut) | La ligne est rejouée sur la nouvelle ligne qui la précède avec `git rebase --update-refs` : un commit que la ligne précédente contient déjà par son contenu est écarté, donc un correctif cherry-pické sur la ligne n’est pas appliqué deux fois. Les **branches de tickets ouvertes** de ce dépôt suivent (ci-dessous), et la ligne est poussée avec un lease. Il faut git 2.38 ou plus récent |
| `merge`           | La ligne qui la précède est fusionnée dans la ligne par un commit de fusion, et poussée en avance rapide, sous le lease sur le commit lu : rien n’est réécrit. Aucune branche de ticket n’est touchée : elles fusionnent leur ligne quand elles en ont besoin                                                                                                                                   |

**Les branches de tickets.** En mode rebase, une branche de ticket bâtie sur une ligne resterait sur les anciens commits quand la ligne est réécrite. La tête de chaque pull request ouverte de ce dépôt
vers une ligne rebasée est rebasée sur la nouvelle ligne et poussée avec elle, brouillon compris. Une pull request dont la base est elle-même la tête d’une autre pull request (une pile) suit la
branche sur laquelle elle est empilée, la base d’abord, pour que la pile reste une pile sur origin ; celle qui est empilée sur une branche non déplacée est listée à la main, avec la branche qu’elle
attend. Une tête est laissée telle quelle, et listée **à la main** dans le plan, quand :

- elle est dans un fork (ce dépôt n’a pas cette branche) ;
- son nom n’est pas celui d’une branche de ticket (`workflow.branchNaming` : les modèles qui portent un numéro de ticket, `feature/{N}-…` et `fix/{N}-…` par défaut), si bien que la branche d’un robot
  ou celle d’une personne n’est jamais réécrite ;
- origin n’a plus le commit que la pull request montrait (quelqu’un a poussé depuis) ;
- elle est extraite dans un worktree de ce clone, ou ce worktree est en plein rebase (git dit son HEAD détaché, et c’est le travail en cours de quelqu’un) ;
- c’est une branche qui n’est jamais réécrite.

Une ligne déjà à jour (`already`) dont les branches de tickets ont été coupées depuis les commits qu’elle avait avant d’être réécrite déplace ces branches sur elle et ne pousse qu’elles (`restacked`)
: ce clone les retrouve dans le reflog de `origin/<line>`, c’est donc le clone qui a lancé la synchronisation, ou récupéré la ligne réécrite, qui le sait. La liste des pull requests ouvertes se lit
par `gh pr list` : un projet dont le code n’est pas sur GitHub, un appel qui échoue, ou un dépôt de plus de 500 pull requests ouvertes (la liste serait coupée) refuse un rebase (code de sortie 1)
plutôt que de laisser les tickets derrière.

**Le plan.** Rien n’est modifié avant que le plan soit imprimé, et `--dry-run` s’arrête là. La commande récupère origin (ce qui ne déplace que les branches de suivi distantes de ce clone), lit les
lignes, les milestones, les pull requests ouvertes et, sur GitHub, les rulesets du dépôt, puis imprime une rangée par ligne (`release line, never rewritten`, `working branch, never rewritten`,
`already on <ligne>`, `rebase onto <ligne>` avec le commit qu’elle remplace et le nombre de commits rejoués, ou `merge <ligne>`), les tickets qui la suivent, les tickets laissés à la main, les
branches poussées, et les avertissements. Un avertissement dit quand la ligne de release contient des correctifs qui manquent à la branche de travail (ouvrez une pull request de la ligne de release
vers la branche de travail et fusionnez-la avec un commit de fusion : cette commande n’écrit ni l’une ni l’autre).

**Où le travail se fait.** Dans un dépôt de travail jetable du répertoire temporaire de la machine, qui lit les commits de ce clone et ne contient d’autres branches que celles de l’exécution. Ce
checkout, sa branche, son index et ses branches locales ne sont jamais touchés, et aucun hook ne s’exécute. (Un worktree de ce clone partagerait ses branches, et `git rebase --update-refs` déplacerait
chaque branche locale située dans l’intervalle qu’il rejoue : c’est pourquoi il n’est pas utilisé.) Les commits qu’il fabrique sont poussés depuis ce clone, avec ses identifiants, et le dépôt jetable
ainsi que les références temporaires qu’il laisse dans ce clone (`refs/sf-line-sync/…`) sont supprimés à la fin de l’exécution ; une exécution tuée les laisse, et la suivante les supprime.

**Ce qui est poussé, et comment.** Chaque branche d’une exécution est comparée à une liste qu’aucune option ne lève : jamais la branche de travail, la cible des PR, la branche de release, la branche
par défaut d’origin, une ligne de release (`rc-*` et `workflow.branchNaming.release`), ni une branche que le plan ne nomme pas. La branche par défaut d’origin est celle que ce clone a enregistrée
(`refs/remotes/origin/HEAD`), sinon celle qu’origin nomme (`git ls-remote --symref origin HEAD`) : quand aucune des deux ne la dit, une synchronisation qui a quelque chose à réécrire refuse (code de
sortie 1) plutôt que de pousser avec un nom absent de cette liste (`git remote set-head origin --auto` l’enregistre). Une réécriture est poussée avec `--force-with-lease=refs/heads/<branch>:<commit>`
sur le commit lu juste avant, jamais `--force` et jamais le lease nu qu’un fetch en arrière-plan peut faire réussir, et une ligne et ses tickets sont poussés par un seul `--atomic` : tous ou aucun.
Une fusion est poussée en avance rapide, sous le même lease : une ligne que quelqu’un a déplacée depuis la lecture est refusée même quand le push serait encore une avance rapide. Une URL de push qui
commence par `-`, que git lirait comme une option, est refusée. Un push que refuse origin ou une règle laisse tout où c’était, et une nouvelle exécution réessaie.

**Les commits qu’une synchronisation rejoue ne sont pas signés.** Le dépôt jetable ne lit rien de votre configuration git (ni `commit.gpgsign`, ni un signataire, ni un réglage `rebase.*`) : un
signataire qui échoue ou qui demande une saisie arrêterait un rebase sans aucun fichier en conflit. Un ruleset qui exige des commits signés refuse donc le push, et le rapport le dit avec ses propres
mots ; réglez `sync` sur `merge` pour une telle ligne, ou rebasez-la à la main.

**Un conflit sur une ligne** arrête la cascade à cette ligne (code de sortie 2) : le rapport nomme la ligne, le commit et les fichiers, les lignes précédentes déjà poussées le restent, et rien après
n’est tenté. Réglez-le là où vous travaillez : récupérez, rejouez la ligne sur la nouvelle ligne qui la précède (`git rebase --onto origin/<line before> <old commit> <line>` ; en mode merge
`git merge origin/<line before>`, puis `git commit`, puis `git push origin HEAD:<line>`, qui est une avance rapide), poussez-la, puis relancez `sf workflow line sync`. Les lignes précédentes répondent
`already`, et la cascade reprend à partir d’ici. Un dépôt jetable ne garde aucun état : il n’y a rien à nettoyer du conflit.

**Un conflit sur une branche de ticket** n’arrête pas la ligne : la ligne et les autres tickets sont poussés, le ticket en conflit reste où il est (il est encore sur les anciens commits de sa ligne)
et est listé en `Left for you`, avec les fichiers, le commit, et la commande qui le rejoue depuis le commit sur lequel il était bâti vers la ligne, qui est sur origin à ce stade. La cascade continue,
et la commande sort avec le code 2 pour que personne ne prenne l’exécution pour une réussite nette. Une fois le ticket corrigé et poussé, la relance n’a plus rien à faire ; sinon la relance le tente
de nouveau (ce clone le retrouve dans le reflog de `origin/<line>`).

**Après un rebase, les autres clones.** Une branche réécrite a de nouveaux commits : chaque clone qui l’a la réinitialise (`git fetch origin`, puis `git reset --hard origin/<branch>`), ou déplace ce
qu’il n’a pas poussé avec `git rebase --onto origin/<branch> <old commit> <sa branche>`. Ce clone est prévenu de celles de ses branches locales qui portent des commits qu’origin n’a pas, et de celles
qui sont extraites dans un worktree : elles sont laissées telles quelles. Le rapport se termine par la commande qui remet chaque branche poussée où elle était, sous le lease sur le commit où elle a
été poussée.

**Les codes de sortie, et ce qui l’arrête avant tout push.**

| Code | Sens                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Chaque ligne est sur la ligne qui la précède (synchronisée maintenant, ou `already`), ou c’était un essai à blanc qui peut aller de l’avant                                                                                                                                                                                                                                                                                              |
| `2`  | Une règle l’a refusée, un conflit l’a arrêtée, ou une branche de ticket est entrée en conflit et vous est laissée. Une règle : une erreur dans les lignes, une ligne de milestone hors d’ordre, un outil de tickets qui ne liste aucune milestone, une ligne qui n’est pas sur origin, ou un ruleset qui refuse les push forcés sur une ligne qui serait rebasée (`sync: merge` ne force jamais, donc il n’est pas interrogé)            |
| `1`  | La commande est mal utilisée, ou elle n’a pas pu trancher (milestones illisibles, pull requests ouvertes illisibles ou plus de 500 en mode rebase, ascendance ou worktrees inconnus, branche par défaut d’origin inconnue, clone superficiel, git plus ancien que 2.38 en mode rebase, pas d’`origin`), ou une étape a échoué (un push refusé, un lease perdu) : le rapport dit ce qui est en place et la même commande termine le reste |

Les rulesets se lisent comme `line create` les lit. Un ruleset qui n’est pas le nôtre n’est jamais modifié : le refus le nomme, avec son origine, et dit quoi faire (en exclure les lignes, ou régler
`sync` sur `merge`). Un ruleset à nous laissé par `sync: merge` est nommé aussi : `sf workflow line create --milestone <version>` le supprime.

**Qui la lance.** La session ou le développeur. Dans Claude Code la commande demande avant de s’exécuter, `--dry-run` compris, et le hook de garde refuse à un agent délégué toutes les formes sauf
`--dry-run` : un agent qui trouve une ligne en retard dit laquelle et laisse le développeur décider, et peut lire ce que la synchronisation ferait avec `--dry-run`.

### Créer la branche d’un ticket depuis sa ligne

Le travail d’un ticket part de la ligne à laquelle il appartient, et sa pull request retourne dans cette ligne. `workflow-cli.sh base-branch <ticket>` nomme la branche : elle l’imprime sur stdout, dit
pourquoi sur stderr et ne modifie rien. Elle lit les labels et la milestone du ticket par l’outil de tickets, et les lignes par `sf workflow line list --json` : elle ne déduit jamais une ligne
elle-même.

| Le ticket                                                                                  | Sa base                                                                  |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| porte le label d’un stream déclaré, ou est dans l’une des milestones que le stream possède | la branche du stream (`workflow.branchNaming.stream`)                    |
| est dans une milestone qui a une ligne de release ou de milestone                          | cette ligne                                                              |
| est dans la milestone active, dans une milestone sans ligne, ou dans aucune milestone      | la cible des PR : `workflow.prTargetBranch`, sinon la branche de travail |

La base sert à deux endroits, et les deux la nomment de la même façon :

- **Le worktree.** Le brief de délégation la nomme comme la branche dont le worktree de l’agent est tiré (`git worktree add <chemin> -b <branche> origin/<base>`), et un ticket construit par la session
  en part aussi.
- **La pull request.** `create-pr` ouvre la pull request vers elle, en passant `--base` au script des pull requests (`github-pr-cli.sh`). Une pull request de release continue d’aller vers la branche
  de release, quelle que soit la milestone du ticket de release, et un `--base` donné par l’appelant l’emporte.

Un projet sans lignes ne voit aucune différence : chaque ticket répond la cible des PR, comme avant.

**Quand la base ne peut pas être tranchée.** La commande ne devine jamais une ligne, et dit ce qu’elle a fait.

- Un stream, ou une ligne de milestone, dont la branche n’est pas sur origin (ou n’est que dans ce clone) arrête la commande, avec le code de sortie 2 et sans pull request : il n’y a rien d’où partir,
  et une pull request vers la cible des PR livrerait le travail de la ligne au mauvais endroit. Créez ou poussez la branche, puis recommencez.
- Un ticket qui correspond à plusieurs streams l’arrête aussi : gardez-en un seul sur le ticket.
- Un outil de tickets qui refuse de dire la milestone du ticket (code de sortie 2 de `milestone of`, par exemple pour un ticket dans deux releases) l’arrête également, avec le code de sortie 2 et la
  raison de l’outil : corrigez le ticket, puis recommencez.
- Quand les lignes ne peuvent pas être confirmées (aucune CLI trouvée, `sf workflow line list` en échec, milestones non lues, ou un outil de tickets plus ancien que la CLI du workflow, qui ne sait pas
  répondre à `milestone of`), la cible des PR est utilisée et un avertissement sur stderr dit pourquoi. Si la milestone a une ligne, partez-en à la main et ouvrez la pull request vers elle.

**Ce que la pull request exécute.** Les workflows de CI que `sf new` génère s’exécutent sur un push, une pull request et un merge group vers la branche de travail, la branche de release et chaque
ligne : `rc-*`, `milestone/**` et `stream/**`, dérivés de `workflow.branchNaming` quand un projet renomme ses motifs. Le workflow de sécurité des dépendances s’exécute aussi sur une pull request vers
elles. Une pull request vers une ligne rapporte donc les checks que le projet exige. `sf update` rafraîchit les deux fichiers, et les workflows de ce dépôt nomment les mêmes lignes.

**Revue et Done.** Une pull request vers une ligne fait avancer son ticket comme une pull request vers la cible des PR : `sync-pr-review` le passe en In review puis en Done, et
`update-status <ticket> Done` accepte la fusion. Voir [Done et revue sur une ligne](#done-et-revue-sur-une-ligne).

### Déplacer un ticket vers une autre ligne

La milestone d’un ticket dit sur quelle ligne son travail est livré. Changer la milestone seule (`workflow-cli.sh milestone assign`) laisse le travail où il était : la pull request va toujours dans la
ligne de l’ancienne milestone, ou le commit qui a été fusionné est sur une ligne qui livre trop tard ou trop tôt. `sf workflow line move` change la milestone et emmène le travail avec elle.

```bash
sf workflow line move 1439 1.8.0              # imprimer le plan, puis déplacer le ticket et son travail vers la ligne de v1.8.0
sf workflow line move 1439 1.8.0 --dry-run    # tout lire et imprimer le plan : rien n'est retargeté, poussé, ouvert ni écrit
sf workflow line move 1439 1.8.0 --timeout 30 # secondes dont chaque appel à l'outil de tickets dispose, de 1 à 600 (15 par défaut)
```

`<milestone>` est la version d’une milestone ouverte, avec ou sans `v` (`1.8.0`, `v1.8.0`). Sa ligne est la ligne de release ou la ligne de milestone de cette version, ou la branche de travail quand
la milestone est la milestone active. `--timeout` borne les appels à l’outil de tickets et à la forge, pas git : un fetch et un push ont leurs propres bornes.

**Ce qu’elle fait** dépend de l’endroit où se trouve le travail du ticket. Le travail se retrouve par son contenu (`workflow-cli.sh work-present`), sur la plus ancienne ligne qui le contient : une
ligne rebasée depuis la fusion répond donc quand même. Les pull requests du ticket sont listées sur le dépôt, 1 000 au plus : quand autant reviennent, celle du ticket peut être au-delà, et la commande
dit qu’elle ne peut pas répondre (code de sortie 1) au lieu de ne déplacer que la milestone.

| Le travail du ticket                                                                                               | Ce que fait la commande                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| aucun : ni pull request ouverte, ni fusionnée                                                                      | pose la milestone                                                                                                                                                                                                                                                                                          |
| une pull request ouverte, vers une autre base que la ligne de la nouvelle milestone                                | la **retargete** vers cette ligne (`gh pr edit --base`, puis relit la base sur la forge : seul ce que la forge confirme est annoncé comme fait) et pose la milestone. Une pull request prête est retargetée aussi, avec un avertissement : les checks lancés contre son ancienne base ne sont pas relancés |
| fusionné dans une ligne qui livre **après** la nouvelle milestone, en un seul commit de squash                     | l’**applique à nouveau** sur une nouvelle branche de la nouvelle ligne, avec une nouvelle pull request **brouillon**, puis pose la milestone. Le commit reste sur la ligne suivante, où la cascade des lignes ([Garder les lignes à jour](#garder-les-lignes-a-jour)) écarte la seconde copie par contenu  |
| fusionné dans la branche de travail, la branche de release, ou une ligne qui livre **avant** la nouvelle milestone | **refuse** : le déplacer plus tard le livrerait plus tôt que ne le dit sa milestone. Annulez-le sur cette ligne par une pull request à part, et appliquez-le à nouveau sur la nouvelle ligne par une autre                                                                                                 |

**Retarget.** La pull request doit être de ce dépôt, ouverte, et la seule du ticket (sa tête suit le nommage de livraison, `workflow.branchNaming`), et sa base doit être une ligne ou la cible des PR,
jamais la branche d’un autre ticket (une pile) ni la branche de release. Le retarget ne doit pas changer ce qu’elle montre : la ligne dans laquelle elle irait doit contenir le commit d’où la branche a
été tirée. Passer à une ligne **suivante** qui n’a pas ce commit est refusé, avec `sf workflow line sync` comme issue ; passer à une ligne **précédente** depuis une branche qui porte les commits de la
ligne suivante est refusé, avec le `git rebase --onto origin/<ligne> <point de fourche> <branche>` et le `git push --force-with-lease=…` que lance le développeur. **La commande ne réécrit jamais la
branche d’un ticket.**

**Appliquer à nouveau.** Le commit de squash se retrouve par son contenu : l’identifiant de patch du diff complet de la pull request fusionnée, parmi les commits que la ligne a pris depuis la fusion.
Une pull request fusionnée avec un commit de merge, ou avec plusieurs commits, n’a pas un tel commit et est refusée (`not-squashed`), avec le `git cherry-pick -x` à lancer à la main. Le commit est
cherry-pické avec `-x` sur la pointe de la nouvelle ligne **dans un dépôt jetable, avant que rien ne soit écrit** : un conflit est donc trouvé alors que rien n’a changé (`conflict`, code de sortie 2,
avec les fichiers et les commandes pour le faire à la main). La branche s’appelle `<tête de la pull request fusionnée>-<version>` (`feature/42-thing-1.7.0`), de sorte que chaque garde retrouve la
branche du ticket par son numéro. Elle est poussée avec `--force-with-lease=refs/heads/<branche>:` (une valeur attendue vide : le push est refusé si la branche existe, donc rien de ce qui existe n’est
jamais déplacé), jamais avec `--force`, et jamais vers une ligne, la branche de travail ou la branche de release. La nouvelle pull request est ouverte avec
`workflow-cli.sh create-pr <ticket> --draft --head <branche> --base <ligne>` depuis un checkout détaché du dossier temporaire : ce checkout, sa branche et ses fichiers ne sont pas touchés.

**Le ticket et ses enfants.**

- Un ticket fermé ou en Done repasse en AI testing, pour que la porte de la milestone le compte à nouveau : son travail est de nouveau dans une pull request. La milestone est posée d’abord, puis le
  ticket est rouvert : `workflow-cli.sh update-status` s’exécute depuis un worktree du dossier temporaire qui a la nouvelle branche extraite au commit poussé, parce que les gardes de ce statut
  regardent la branche sur laquelle elles s’exécutent (depuis ce checkout, elles trouveraient la tête fusionnée à côté de la nouvelle branche, ou la branche d’un autre ticket, et refuseraient).
  L’adaptateur rouvre une issue fermée dès que le statut visé n’est pas Done, et la commande relit l’issue : une étape qui la laisse fermée a échoué. Une branche locale de ce nom que ce clone a déjà
  n’est utilisée que si elle est au commit poussé, et n’est jamais déplacée. Un refus de cette transition laisse le travail, la milestone et le commentaire en place, et est rapporté avec la commande à
  lancer à la main : relancez le déplacement, il termine le reste.
- Sur Jira, un ticket est rouvert par son seul passage en AI testing, et rien n’est demandé aux issues de GitHub. Quand le workflow Jira n’a pas de transition de Done vers AI testing, le ticket y va
  en passant par Backlog et In progress. Si Jira l’arrête en chemin, le rapport dit à quel statut il est : reprenez-le de là avec `update-status`, car le ticket est de nouveau ouvert et une relance le
  laisse où il est.
- Les enfants ouverts qui atterrissent sur la branche du ticket (`nature:bundled-pr`) changent de milestone avec lui. Les autres enfants gardent la leur et sont listés : chacun a sa propre ligne.
- Un commentaire sur le ticket consigne le déplacement. C’est au mieux : un commentaire qui ne peut pas être posté est un avertissement, pas un échec.

**Ce qui l’arrête.** Chaque refus imprime ce qui a été trouvé, quoi faire, et ne change rien :

| Code                     | Quand                                                                                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `epic`                   | le ticket est une Epic : elle ne porte aucun travail. Déplacez ses enfants                                                                                                                                     |
| `stream`                 | le ticket appartient à un stream, ou la milestone à un : un stream n’est pas une ligne de milestone                                                                                                            |
| `target-missing`         | aucune milestone ouverte ne porte le titre de la version (`workflow-cli.sh milestone create` la crée)                                                                                                          |
| `target-duplicate`       | deux milestones ouvertes portent le titre de la version                                                                                                                                                        |
| `target-no-line`         | la milestone n’a pas de ligne sur origin : créez-la (`sf workflow line create --milestone <version>`) ou poussez-la. Un ticket sans travail n’en a pas besoin                                                  |
| `several-pull-requests`  | le ticket a plus d’une pull request ouverte, ou une ouverte en plus de fusionnées : on ne peut pas dire laquelle porte le travail. Des fusionnées seules sont appliquées ensemble, dans l’ordre de leur fusion |
| `stacked`                | la pull request va dans la branche d’un autre ticket, ou dans la branche de release                                                                                                                            |
| `cross-repository`       | la pull request vient d’un fork                                                                                                                                                                                |
| `line-behind`            | la ligne dans laquelle elle irait n’a pas le commit d’où la branche a été tirée : mettez d’abord les lignes à jour                                                                                             |
| `needs-rebase`           | la branche porte les commits de la ligne d’où elle a été tirée, que la ligne précédente n’a pas : le rebase à lancer est imprimé                                                                               |
| `shipped-earlier`        | le travail est sur une ligne qui livre avant la nouvelle milestone : il serait livré plus tôt que sa milestone                                                                                                 |
| `not-squashed`           | le travail fusionné n’est pas un seul commit de squash de la ligne                                                                                                                                             |
| `branch-taken`           | une branche de ce nom est sur origin et ne contient pas le travail                                                                                                                                             |
| `conflict`               | le cherry-pick ne s’applique pas sur la nouvelle ligne                                                                                                                                                         |
| `milestones-unsupported` | l’outil de tickets du projet n’a pas de milestones : il n’y en a aucune où déplacer le ticket. Déplacez le travail à la main                                                                                   |
| `milestones-unreadable`  | les milestones n’ont pas pu être lues (un appel en échec, `--no-network`) : elle ne peut pas trancher                                                                                                          |
| `unknown`                | git ou l’outil de tickets n’a pas pu dire (un point de fourche, un identifiant de patch, où est le travail)                                                                                                    |

**Une relance termine le reste.** Chaque étape dit ce qu’elle a fait et chacune est idempotente : une pull request qui va déjà dans la ligne, une branche qui est sur origin avec le travail, une pull
request ouverte de cette branche vers la ligne, un ticket déjà dans la milestone sont tous `already`. Le travail passe d’abord : rien de ce qui déplace le ticket ne suit une de ses étapes qui a échoué
(un ticket dans la nouvelle milestone avec son travail sur l’ancienne ligne est l’état que cette commande existe pour éviter), et le rapport dit ce qui est en place et quoi faire à la main.

**Les codes de sortie.**

| Code | Sens                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Le ticket est dans la milestone et son travail est en route vers la ligne (déplacé maintenant, ou déjà), ou c’était un essai à blanc qui peut aller de l’avant                                                |
| `2`  | Une règle l’a refusée et rien n’a été changé (un cherry-pick qui entre en conflit est trouvé avant que rien ne soit poussé)                                                                                   |
| `1`  | La commande est mal utilisée, elle n’a pas pu trancher (et rien n’a été changé), ou une étape a échoué après qu’une autre a réussi : le rapport dit ce qui est en place, et la même commande termine le reste |

**Qui la lance.** La session ou le développeur. Dans Claude Code la commande demande avant de s’exécuter, `--dry-run` compris, et le hook de garde refuse à un agent délégué toutes les formes sauf
`--dry-run` : un agent qui trouve un ticket dans la mauvaise milestone dit laquelle et laisse le développeur décider. `workflow-cli.sh milestone assign` dit, quand il laisse derrière lui une pull
request ouverte, que cette commande déplace les deux.

### Done et revue sur une ligne

Un ticket dont la pull request va dans une ligne est livré quand cette pull request y est fusionnée, et pas seulement quand elle atteint la cible des PR. Deux vérifications la lisent, et toutes deux
interrogent le manifeste et le ticket, jamais le résolveur : la ligne existe (la pull request y a été fusionnée), la seule question est donc de savoir si c’est celle du ticket, et l’Action GitHub qui
exécute `sync-pr-review` n’a pas de CLI `sf` à interroger.

**`update-status <ticket> Done`.** Le garde-fou de PR fusionnée cherche d’abord une pull request du ticket fusionnée dans la cible des PR, comme il l’a toujours fait, et ne demande alors rien de plus
à l’outil de tickets. Ce n’est que s’il n’y en a aucune qu’il regarde les pull requests propres du ticket (une branche `feature/…` ou `fix/…` de ce dépôt) fusionnées dans une ligne, et retient celle
dont la ligne est celle du ticket :

| Le ticket                                                                         | La ligne dans laquelle il peut être livré                                                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| appartient à un stream (son label, ou l’une des milestones que le stream possède) | la branche du stream (`workflow.branchNaming.stream`), et aucune autre ligne                                  |
| n’appartient à aucun stream et est dans une milestone                             | la ligne de release ou la ligne de milestone de la version de cette milestone, comme `rc-1.6.0` pour `v1.6.0` |

La version d’un titre de milestone et celle d’une branche se lisent comme le résolveur les lit : un `v` initial est retiré, les métadonnées de build (`+build`) sont ignorées, et le reste doit être une
version sémantique stricte. Une branche que deux motifs reconnaissent, un stream qu’aucune entrée de `workflow.lines.streams` ne déclare, et une branche qui ne porte le nom d’aucune version ne sont
pas une ligne. Le garde-fou lit la milestone avec `milestone of` : un outil de tickets qui ne sait pas y répondre ne peut pas faire passer Done sur une ligne (lancez `sf update` pour l’adaptateur).

Une pull request fusionnée dans la ligne d’un autre ticket est refusée, et le refus nomme la pull request, la ligne, ce à quoi la ligne appartient et ce à quoi le ticket appartient :

```text
✗ Ticket #42 has no verified merged PR into its line — cannot transition to 'Done'. Its own pull requests merged into other lines:
  #333 merged into milestone/1.8.0: milestone/1.8.0 is the line of version 1.8.0, and the ticket is in the milestone v1.7.0 (version 1.7.0)
```

Un label ou une milestone qui ne peut pas être lu refuse avec cette cause : une ligne n’est jamais prise pour celle du ticket sur une supposition. Le refus se termine par la ligne qui renvoie l’agent
au développeur, seul à appliquer une échappatoire.

**`sync-pr-review`.** L’écouteur prend une ligne pour une cible de livraison, comme la cible des PR. Une pull request vers une ligne qui sort du brouillon fait passer son ticket en In review, et celle
qui est fusionnée le fait passer en Done par le `update-status` gardé ci-dessus. Les règles d’une cible qui n’est pas la branche par défaut s’appliquent sans changement : le corps porte une ligne
`Resolves #<ticket>` par ticket (ou `Part of #<ticket>` pour une livraison partielle), et la tête nomme le ticket. Une pull request vers une branche qui n’est ni la cible des PR, ni la branche de
release, ni une ligne est toujours rejetée, et le rejet nomme les motifs de ligne (`rc-{version}`, `milestone/{version}`, `stream/{name}`, ou ce que dit `workflow.branchNaming`).

**Le ticket de release d’une ligne.** Une ligne de release (`rc-1.6.0`) reçoit des correctifs tardifs par les pull requests d’autres tickets. Leurs commits nomment leurs propres tickets : ils liaient
donc aussi la branche RC à ces tickets et laissaient le ticket de release ambigu. Les tickets des pull requests fusionnées dans la branche RC elle-même ne comptent plus dans ce lien, qu’elles aient
été fusionnées, squashées ou rebasées ; un commit poussé directement sur la branche compte toujours.

**Limites.**

- Une pull request qui résout plusieurs tickets vers une ligne ne fait avancer que le ticket de sa branche. Les autres sont refusés par leur nom dans le résumé et la vérification échoue, parce que les
  garde-fous retrouvent la pull request propre d’un ticket par sa branche : livrez chacun avec une pull request à lui.
- Une ligne amenée sur une autre ne livre aucun ticket. `sf workflow line sync` tient les lignes à jour en les poussant, sans aucune pull request
  ([Garder les lignes à jour](#garder-les-lignes-a-jour)) ; l’atterrissage d’une ligne de milestone ou d’un stream sur la branche de travail est une pull request qui ne livre aucun ticket non plus
  ([Faire atterrir une ligne](#faire-atterrir-une-ligne)) : la vérification de revue la valide et celle de fusion l’écarte, chacune avec une notice, et la branche de release ramenée est écartée de la
  même façon.
- L’Action exécute la CLI du workflow de la branche dans laquelle va la pull request. Une ligne créée avant cette mise à jour exécute donc sa propre CLI plus ancienne, qui refuse encore Done sur une
  ligne : mettez la ligne à jour avec la branche de travail (`sf workflow line sync`), ou lancez `update-status <ticket> Done` depuis un checkout qui a la nouvelle CLI.

### Faire atterrir une ligne

Quand la milestone qui précède une ligne est livrée, la ligne est la prochaine à rejoindre la branche de travail : ses commits deviennent ceux de la branche de travail, et sa propre branche ne sert
plus. `sf workflow line land` fait la part qui n’est pas une fusion, et s’arrête là où la fusion est celle du développeur.

```bash
sf workflow line land 1.7.0                  # mettre milestone/1.7.0 à jour, ouvrir sa pull request d'atterrissage et attendre ; relancer après la fusion
sf workflow line land milestone/1.7.0        # la même chose, en nommant la branche (une version, avec ou sans le v, ou un nom de branche)
sf workflow line land --stream skylode       # un stream revient de la même façon, en dehors de l'ordre des releases
sf workflow line land 1.7.0 --ticket 1440    # nommer le ticket dans le titre de la pull request d'atterrissage
sf workflow line land 1.7.0 --dry-run        # tout lire et imprimer le plan : rien n'est rebasé, poussé, ouvert, retargeté ni supprimé
sf workflow line land 1.7.0 --timeout 30     # secondes dont chaque appel à l'outil de tickets et à l'API GitHub dispose, de 1 à 600 (15 par défaut ; 30 au moins pour l'API GitHub)
```

**La commande ne fusionne jamais.** La branche de travail est protégée par un ruleset qui exige une pull request, et fusionner est l’affaire du développeur. Un atterrissage prend donc deux lancements,
avec la fusion entre les deux :

1. **Premier lancement.** Elle met la ligne à jour sur la branche de travail (un rebase simple, ou la branche de travail fusionnée dans la ligne quand `workflow.lines.sync` vaut `merge`), pousse la
   ligne avec un bail, ouvre une pull request **brouillon** de la ligne vers la branche de travail, et s’arrête avec le code de sortie 0 : `Line land: <ligne> waits for the merge of #N`. Le rapport
   imprime la commande pour la fusionner, `gh pr merge <N> --merge` ou `--rebase` selon `workflow.lines.land` (le bouton de GitHub garde la dernière méthode utilisée : elle est donc nommée). Lancez le
   pipeline local sur la ligne, sortez la pull request du brouillon, et fusionnez-la.
2. **Second lancement.** La commande constate que la ligne est sur la branche de travail, retargete vers la branche de travail chaque pull request ouverte qui va encore dans la ligne, une par une et
   relue sur la forge, supprime la ligne sur origin, et retire un stream de `workflow.lines.streams` du **checkout courant**, sans le commiter. Puis elle dit quelles lignes restent, dans l’ordre.
3. **Un troisième lancement** trouve la ligne disparue et l’atterrissage sur la branche de travail, et répond `already`.

**L’ordre des releases n’est demandé qu’au premier lancement.** Une milestone ouverte avant la ligne, une ligne de release ouverte et un stream qui possède une milestone ouverte arrêtent la
préparation d’un atterrissage. Une fois la ligne sur la branche de travail, la fusion est faite : une ligne de release coupée ou une milestone fermée depuis n’empêche pas le second lancement de
retargeter et de supprimer la ligne, que le bail protège.

**Ce qui compte comme atterri.** La pointe de la ligne est sur la branche de travail, ou une pull request d’atterrissage fusionnée l’y a mise (son commit de fusion est sur la branche de travail, et sa
tête est la pointe de la ligne, ou la ligne contient chaque patch de la pull request par contenu). **Des patchs qui sont sur la branche de travail sans pull request fusionnée pour dire comment ils y
sont arrivés ne sont pas un atterrissage** : ils ont pu être cherry-pickés à la main, ou être le même changement fait deux fois. La commande prépare la ligne telle qu’elle est (sans rebase, qui n’en
laisserait rien), ouvre la pull request d’atterrissage, et ne supprime jamais la ligne sur cette supposition : fusionnez la pull request ou fermez-la. **Un nom survit à une ligne** : une pull request
fusionnée ne compte pour une ligne que si son commit de fusion n’est pas dans la ligne ; un stream ou une ligne de milestone qui a atterri, a été supprimé puis recoupé depuis la branche de travail
sous le même nom est donc une nouvelle ligne à faire atterrir, pas une ligne qui a grandi après sa fusion, ni une déclaration du manifeste à retirer.

**La façon dont la ligne rejoint la branche de travail** est `workflow.lines.land` ([Réglages des lignes](#reglages-des-lignes)). La commande accepte ce qu’elle trouve, et avertit quand cela diffère
du réglage :

| `land`               | Ce que fait la fusion de la pull request d’atterrissage                                                                                                  | Comment on la reconnaît                                                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `merge` (par défaut) | Un seul commit de merge sur la branche de travail, que `git revert -m 1` annule aussitôt. La ligne est d’abord à jour : le merge est donc propre         | La pointe de la ligne est le second parent d’un commit de merge de la branche de travail                                                                  |
| `rebase`             | La branche de travail reprend les commits de la ligne, en historique linéaire : elle avance en fast-forward sur la ligne rebasée, ou la forge les rejoue | Une pull request fusionnée y a mis la ligne, et chaque patch de la ligne est sur la branche de travail, par contenu, avec d’autres identifiants de commit |
| (un squash)          | Un seul commit qui contient toute la ligne. Ce n’est pas ce que demande le réglage : l’historique de la ligne est perdu, et l’avertissement le dit       | La pull request fusionnée avait la pointe de la ligne pour tête, et aucun patch n’est là un à un                                                          |

Un commit de merge est accepté sous `rebase` et un rebase sous `merge` : un rebase simple aplatirait un commit de merge, la commande ne rebase donc jamais avec `--rebase-merges`, et elle ne demande
pas au développeur de refaire une fusion qui est faite.

**Ce qui l’arrête.** Chaque refus imprime ce qui a été trouvé, quoi faire, et ne change rien :

| Code                     | Quand                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not-a-line`             | l’argument n’est ni une version, ni un nom de stream, ni la branche d’une ligne de ce projet (elle ne correspond à aucun motif de milestone, de stream ou de release)                                                                                                                                                                                                   |
| `working-branch`         | l’argument est la branche de travail : c’est là qu’une ligne atterrit                                                                                                                                                                                                                                                                                                   |
| `release-line`           | l’argument est une ligne de release : une release est livrée par sa pull request de release vers la branche de release, jamais par un atterrissage, et son travail revient par la pull request de retour                                                                                                                                                                |
| `line-not-on-origin`     | la ligne n’est pas sur origin et aucune pull request fusionnée ne l’a fait atterrir sur la branche de travail (la commande en cherche une) : publiez la ligne si elle n’existe que dans ce clone, ou vérifiez le nom                                                                                                                                                    |
| `error-issue`            | le résolveur a trouvé une erreur dans les lignes (un recouvrement de motifs, des dates d’échéance qu’il ne sait pas ordonner) : corrigez-la d’abord, `sf workflow line list` donne le remède                                                                                                                                                                            |
| `milestones-unsupported` | l’outil de tickets du projet n’a pas de milestones : l’ordre des releases ne peut pas être connu                                                                                                                                                                                                                                                                        |
| `milestones-unreadable`  | les milestones n’ont pas pu être lues (un appel en échec, `--no-network`) : elle ne peut pas trancher                                                                                                                                                                                                                                                                   |
| `milestone-missing`      | aucune milestone ouverte ne porte le titre de la version                                                                                                                                                                                                                                                                                                                |
| `milestone-duplicate`    | deux milestones ouvertes portent le titre de la version                                                                                                                                                                                                                                                                                                                 |
| `milestone-of-stream`    | la milestone appartient à un stream : faites atterrir le stream avec `--stream`                                                                                                                                                                                                                                                                                         |
| `earlier-milestone-open` | **une milestone qui la précède dans l’ordre des releases est encore ouverte** : faites atterrir la ligne une fois cette version livrée et sa milestone fermée (l’ordre est celui du résolveur : échéance, puis version)                                                                                                                                                 |
| `release-line-open`      | une ligne de release est ouverte : une release est livrée avant qu’une ligne de milestone n’atterrisse                                                                                                                                                                                                                                                                  |
| `release-not-synced`     | la branche de release contient des commits que la branche de travail n’a pas : la release livrée n’est pas ramenée. Fusionnez d’abord la pull request de retour, avec un commit de merge                                                                                                                                                                                |
| `release-sync-unknown`   | git n’a pas pu dire si la branche de release est ramenée                                                                                                                                                                                                                                                                                                                |
| `stream-milestone-open`  | un stream possède encore une milestone ouverte : il a du travail en cours                                                                                                                                                                                                                                                                                               |
| `protection-refuses`     | un ruleset refuse le push de la mise à jour finale : les push forcés quand c’est un rebase (laisser la ligne accepter un push forcé avec un bail, ou passer `sync` à `merge`), ou tout push quand c’est un merge (une règle qui restreint les mises à jour, exige une pull request ou un historique linéaire). Le refus nomme le ruleset, avant que rien ne soit poussé |
| `deletion-refused`       | un ruleset interdit de supprimer la branche de la ligne : l’atterrissage finirait avec une ligne qui ne peut pas partir. Il nomme le ruleset                                                                                                                                                                                                                            |
| `moved-after-merge`      | la ligne a des commits poussés après la fusion de sa pull request d’atterrissage : la supprimer les perdrait. Ouvrez une nouvelle pull request d’atterrissage, ou récupérez-les à la main                                                                                                                                                                               |
| `forge-unread`           | les pull requests de la ligne n’ont pas pu être lues (`gh` a échoué, ou plus de 100 ont répondu et la liste est coupée) : elle ne peut pas dire si la ligne a atterri. Code de sortie 1                                                                                                                                                                                 |
| `ancestry-unknown`       | git n’a pas pu dire comment la ligne et la branche de travail se rapportent (un objet manquant, une commande en échec) : lancez `git fetch origin` puis relancez                                                                                                                                                                                                        |
| `default-branch-unknown` | la branche par défaut d’origin est inconnue : il manquerait un nom dans la liste des branches où l’on ne pousse jamais                                                                                                                                                                                                                                                  |
| `shallow-clone`          | ce clone est superficiel : il ne contient pas l’historique des lignes (`git fetch --unshallow`)                                                                                                                                                                                                                                                                         |
| `git-too-old`            | git est plus ancien que 2.29, que la commande exige pour ramener dans ce clone les commits de la mise à jour finale                                                                                                                                                                                                                                                     |

**Où le travail est fait, et ce qui est poussé.** La mise à jour finale est faite dans un dépôt jetable, comme le fait `line sync` : ce checkout, sa branche, son index et ses branches locales ne sont
jamais touchés, et aucun hook ne s’exécute. La ligne est poussée avec `--force-with-lease=refs/heads/<ligne>:<commit>` sur le commit qui a été lu, en fast-forward en mode merge, jamais avec `--force`.
La suppression est le push d’une source vide, `:refs/heads/<ligne>`, sous le bail du commit que la commande a vérifié : une ligne qui a bougé depuis est refusée, pas supprimée. La branche de travail,
la cible des PR, la branche de release, la branche par défaut d’origin et les lignes de release sont dans la liste qu’aucune option ne lève. La forge est celle de l’URL d’origin, nommée à chaque
appel, et rien ici n’atteint un point d’entrée de fusion. **Une branche locale de la ligne est laissée où elle est**, et le rapport nomme la commande pour la supprimer.

**Les pull requests des tickets.** Les pull requests ouvertes vers la ligne sont listées dans le plan. Après la fusion, chacune est retargetée vers la branche de travail et sa base relue sur la forge.
Une ligne rebasée ne contient plus les commits d’où ces branches ont été tirées : leurs branches **ont besoin d’un rebase** sur la branche de travail, et le rapport le dit. Un retarget qui échoue
arrête la suppression (code de sortie 1) et une relance termine : la ligne n’est jamais supprimée tant qu’une pull request y va encore. Juste avant le premier retarget, la commande demande à origin où
est la ligne maintenant (`git ls-remote`) : une ligne sur laquelle quelqu’un a poussé depuis qu’elle a été vérifiée arrête le lancement (code de sortie 1) avant qu’aucune pull request soit déplacée.
Les pull requests vers la ligne sont listées une dernière fois juste avant la suppression, et celle qui a été ouverte entre-temps est retargetée avec les autres. **Un retarget n’est pas annulé** quand
une étape suivante échoue : ces pull requests restent sur la branche de travail, et le rapport le dit. Les tickets de ces pull requests ne sont pas touchés ici : chacun arrive en Done quand sa propre
pull request est fusionnée, sur la branche de travail.

**La pull request d’atterrissage ne livre aucun ticket.** Son titre est `chore: land <ligne> on <branche de travail>` (`chore(#N): …` avec `--ticket`), et son corps ne contient aucune ligne `Closes`,
`Fixes` ou `Resolves` ni aucun numéro de ticket. La vérification de revue du workflow la valide sans faire avancer de ticket (`Validated line landing pull request; no ticket transition is required.`)
et **refuse celle dont le corps contient une ligne de clôture** ; la vérification de fusion l’écarte avec une notice. Une pull request d’une ligne vers une autre ligne n’est pas un atterrissage, et
reste laissée à la cascade comme avant.

**Une relance termine le reste.** Chaque étape dit ce qu’elle a fait et est idempotente : une ligne à jour est `already`, une pull request d’atterrissage ouverte est réutilisée, une pull request qui
va déjà dans la branche de travail est `already`, une ligne disparue est `already`. La suppression vient en dernier, et seulement après la réussite de chaque retarget.

**Les codes de sortie.**

| Code | Sens                                                                                                                                                                                                                                                                  |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | La pull request d’atterrissage est ouverte et attend la fusion, ou la ligne a atterri et est supprimée (ou l’était), ou c’était un essai à blanc qui peut aller de l’avant                                                                                            |
| `2`  | Une règle l’a refusée et rien n’a été changé (une milestone qui la précède est ouverte, une ligne de release est ouverte, la release n’est pas ramenée, une règle de la forge refuse le push ou la suppression, la ligne a grandi après sa fusion)                    |
| `1`  | La commande est mal utilisée, elle n’a pas pu trancher (la forge, les milestones, l’historique), la mise à jour finale entre en conflit, ou une étape a échoué après qu’une autre a réussi : le rapport dit ce qui est en place, et la même commande termine le reste |

**Un conflit dans la mise à jour finale** arrête le premier lancement avec le code de sortie 1 avant que rien ne soit poussé : le rapport nomme les fichiers et les commandes pour le résoudre à la main
(un dépôt jetable ne garde aucun état, rien n’est à nettoyer). Corrigez-le là où vous travaillez, poussez la ligne, et relancez la commande.

**Qui la lance.** La session ou le développeur. Dans Claude Code la commande demande avant de s’exécuter, `--dry-run` compris, et le hook de garde refuse à un agent délégué toutes les formes sauf
`--dry-run` : un agent qui trouve une ligne terminée dit laquelle et laisse le développeur décider. Après un atterrissage, `sf workflow line sync` met la ligne suivante sur la nouvelle branche de
travail.

## Prise en charge des outils

| Adaptateur      | Contrat v1                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub Projects | Complet : issues, enfants natifs, champs de statut, milestones, garde-fous de PR et preuves de fusion                                                                     |
| Jira            | En partie : les tickets sont créés et suivent les statuts avec leurs garde-fous ; [ce qui marche aujourd'hui](/fr/skills/tool-skills#ce-qui-marche-avec-jira-aujourd-hui) |
| Linear          | Expérimental : des opérations sur les issues existent, sans garantie de parité complète                                                                                   |
| Notion          | Backend SRS et documentaire, pas un tracker de workflow v1 complet                                                                                                        |

Exécutez `sf status --agent-friendly --no-network` pour inspecter la configuration déclarée sans prétendre que les identifiants ou l’accès réseau fonctionnent. Ne vérifiez la connexion que lorsque la
tâche a réellement besoin du service externe.

## Tickets de rédaction SRS

La rédaction de spécifications n’est pas une livraison de code. Les tickets portant `srs:drafting`, `srs:update` ou `srs:new` restent dans la colonne `In progress` du board et suivent :

```text
AI draft → Human review → Spawning → Done
```

Utilisez `workflow-cli.sh transition-drafting` ; le CLI refuse pour ces tickets les transitions du parcours de code.

## Échappatoires

Le refus d’un garde-fou signifie qu’une condition ou une preuve manque : la réponse est de la fournir. Pour le cas rare où un garde-fou se trompe ou ne peut pas être satisfait, les scripts acceptent
quelques échappatoires explicites. Elles sont à vous, pas à l’agent : positionnez la variable en ligne pour une seule commande, jamais avec `export`, accompagnée de
`SF_WORKFLOW_BYPASS_REASON="<raison>"`. `update-status` affiche alors un avertissement qui nomme la variable et l’enregistre, avec la raison, dans un commentaire du ticket ; complétez ce commentaire
avec les preuves. Un refus n’indique pas à un agent de développement comment contourner le garde-fou : il nomme la prochaine commande légitime et renvoie l’agent vers vous, et un hook refuse l’agent
qui active tout de même une échappatoire ([plus bas](#qui-applique-une-echappatoire)).

| Échappatoire                                                                                | Ce qu’elle désactive                                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `SF_WORKFLOW_BYPASS_SRS_GUARD=1`                                                            | Garde les tickets `srs:*` hors des statuts du parcours de code                                   |
| `SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1`                                                     | Exige un label `complexity:` pour quitter Backlog                                                |
| `SF_WORKFLOW_BYPASS_NATURE_GUARD=1`                                                         | Aiguille selon `nature:*` (Human testing, In review, bundled-PR vers Done)                       |
| `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1`                                                      | Exige la validation de maquette d'un ticket `ui` avant In review ou Human testing                |
| `SF_WORKFLOW_BYPASS_CHILDREN_GUARD=1`                                                       | Exige que chaque enfant natif soit Done avant le parent                                          |
| `SF_WORKFLOW_BYPASS_BUNDLED_PARENT_GUARD=1`                                                 | Exige un parent natif vérifié, qui ne soit pas un Epic, pour un enfant bundled-PR                |
| `SF_WORKFLOW_BYPASS_PUSHED_GUARD=1`                                                         | Exige que le travail du ticket soit commité et poussé avant AI testing                           |
| `SF_WORKFLOW_BYPASS_PR_EXISTENCE_GUARD=1`                                                   | Exige une PR ouverte correspondante (brouillon ou prête) pour Human testing et In review         |
| `SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1`                                                      | Exige une PR fusionnée vérifiée avant Done                                                       |
| `SF_WORKFLOW_BYPASS_BRANCH_GUARD=1` sur `git commit` ou `git push`                          | Le garde-fou de branche des hooks git : le travail se fait sur une branche que nomme le workflow |
| `--bypass-srs <raison>` sur `create-ticket`, `create-subtask`, `create-epic`                | Règle 8 : un ticket d’un type non exempté vient du spawner SRS                                   |
| `--bypass-reason <texte>` sur `srs-cli.sh spawn`                                            | Fixe la raison `--bypass-srs` des tickets créés ; ne désactive aucun contrôle                    |
| `--skip-local-ci "<raison>"` sur `create-pr`, `ready-pr`, `update-status … "Human testing"` | Exige que les statuts de CI locale requis soient verts sur le commit de tête                     |
| `SF_CACHE_BUST=1`                                                                           | Pas un garde-fou : recharge le schéma du board mis en cache                                      |
| `SF_DISABLE_SRS_HOOK=1`                                                                     | Pas un garde-fou : coupe le rappel du détecteur d’intention SRS                                  |

La règle 8 ne demande aucune échappatoire pour un ticket d’un type exempté : par défaut un bug (type `issue`, ou `--complexity bug`) et une tâche interne (`task --internal`, qui lui pose le label
`internal`), que le CLI inscrit sur le ticket sous `srs-exempt: <type>`. Le développeur fixe les types exemptés avec `sf srs ticket-gate exempt <bug|internal-task|task...|none>` ; `sf status` les
affiche. Une story et un epic ne sont jamais exemptés. Le label `internal` n’est pas un label de nature : toute session peut le poser, et il ne saute aucune étape de test (seul le `nature:internal` du
développeur le fait, sur un workflow doté du Human testing).

La règle 8 ne demande pas non plus d’échappatoire pour un ticket qui rédige ou amende le SRS : `create-ticket task "<titre>" --drafting <new|update>` (et
`create-subtask … --type task --drafting <new|update>`) le crée avec son label `srs:new` ou `srs:update` et un corps qui dit qu’il rédige le SRS, quels que soient les types exemptés. Le label le place
sous les garde-fous de rédaction dès sa création : il avance avec `transition-drafting`, `update-status` lui refuse tout statut de test et de revue, et sa phase de spawning crée les tickets de
livraison.

`--bypass-srs` et `--skip-local-ci` exigent une raison. La raison est la trace : choisissez un jeton facile à retrouver avec `grep`, comme `meta-srs-tooling`. `--bypass-srs` la publie sur le ticket
créé et `--skip-local-ci` l’écrit sur la pull request (ou sur le ticket quand aucune pull request ne peut le porter). Les usages légitimes et illégitimes de chaque échappatoire, ainsi que la trace à
laisser, sont décrits dans `.claude/skills/sf-workflow/escape-hatches.md` de tout projet qui installe le workflow.

### Qui applique une échappatoire

Une échappatoire est votre décision, comme chaque choix qu’un garde-fou protège : un ticket saute-t-il Human testing, une pull request est-elle prête, est-elle fusionnée. Un hook `PreToolUse`, écrit
dans `.claude/settings.json` et `.codex/hooks.json` par `sf new`, `sf update` et `sf agents refresh`, refuse un appel Bash d’agent avant qu’il ne s’exécute (et PowerShell sur Claude Code). Il refuse,
dans la session principale comme dans un agent délégué :

- une affectation `SF_WORKFLOW_BYPASS_<X>=…` devant une commande, dans `export`, `env`, `bash -c` ou `eval` (la variable de raison seule n’est pas refusée) ;
- `--skip-local-ci` passé à `workflow-cli.sh`, à `github-pr-cli.sh` (le script de l’hébergeur de code, par où passent les commandes de pull request) ou à `github-projects-cli.sh` ;
- `nature:internal` ou `nature:bundled-pr` posé sur un ticket avec `gh issue edit` ou `gh api` ;
- une affectation `SF_WORKFLOW_ROUTED=…`, aux mêmes endroits qu’une variable de contournement : `workflow-cli.sh create-ticket | create-subtask | create-epic` applique les règles de création (dont la
  règle 8) puis remet au script du board cette seule variable pour ce seul appel, afin que le script du board refuse une création qui n’est pas passée par elles. Ce n’est ni un secret ni une frontière
  de sécurité ; personne d’autre ne la pose. Le hook lit `printf -v` et `read` vers elle, et un enveloppeur tel que `env`, `script`, `watch` ou `arch` ; un fichier de script qui la pose échappe au
  hook. `workflow-cli.sh update-status` la donne aussi pour un passage, avec `SF_WORKFLOW_SYNC_MOVE` quand c’est la synchronisation d’une pull request qui le fait : cette variable est refusée de la
  même façon.

Pour un **agent délégué** seulement (un identifiant d’agent dans l’événement, ou un répertoire de travail sous `.claude/worktrees/` ou `.codex/worktrees/`), il refuse aussi
`sf agents delegation allow|decline|clear`, `ready-pr` (appelé par `workflow-cli.sh`, par `github-pr-cli.sh` ou par le raccourci de `github-projects-cli.sh`) et `gh pr ready`, `gh pr merge`,
`create-ticket … --nature internal` (par `workflow-cli.sh` ou par `github-projects-cli.sh`), `workflow-cli.sh decide`, votre décision sur un spike, `workflow-cli.sh spike revive`, qui revient dessus,
et `workflow-cli.sh spike convert`, qui transforme un ticket en spike. Les mêmes appels depuis le checkout principal sont permis. Les scripts ajoutent une seconde barrière qui ne dépend pas du hook :
`update-status`, `create-pr`, `ready-pr`, `draft-pr` et `local-ci-gate` refusent eux-mêmes une échappatoire, `--skip-local-ci` et `ready-pr` quand ils s’exécutent dans un worktree délégué, chacun des
trois scripts pour son compte, et `decide`, `spike revive` et `spike convert` refusent de s’y exécuter.

Vous appliquez une échappatoire depuis le checkout principal, de l’une de ces deux façons :

- **Claude Code :** tapez la commande dans la session avec un `!` en tête. Elle s’exécute directement, sans passer par l’outil Bash de l’agent, donc le hook ne se déclenche pas, et sa sortie rejoint
  la conversation. `! SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1 SF_WORKFLOW_BYPASS_REASON="hotfix a1b2c3d poussé directement" .claude/skills/sf-workflow/workflow-cli.sh update-status 42 Done`. Le script
  publie toujours le commentaire de contournement.
- **Tout hôte :** votre propre terminal, à la racine du checkout principal. `update-status` et `local-ci-gate` y retrouvent le worktree ou la pull request du ticket.

Les labels de nature, c’est vous qui les ajoutez sur GitHub, ou avec `!` dans Claude Code.

Le même hook tient aussi l’agent à **une commande simple par appel de shell**, ce que lui demande `AGENTS.md`. Un hôte ne peut pas analyser une ligne qui enchaîne des commandes (`&&`, `;`, `||`, un
saut de ligne), substitue la sortie de l’une dans une autre (`$(…)`, accents graves), boucle, lance un script en ligne (`node -e`, `python3 -c`, `bash -c`, `eval`) ou écrit un fichier par heredoc : il
vous demande donc une permission à chaque appel de ce genre, même quand chaque commande qu’il contient est permise. Le hook refuse la ligne et nomme le découpage à faire, si bien que l’agent réécrit
son appel au lieu de vous solliciter. Ce n’est pas une échappatoire : rien ne reste à appliquer de votre côté. C’est actif par défaut (`modules.harness.guard.shellShape` vaut `refuse` quand rien n’est
enregistré, et `sf update` n’écrit rien), et le mode qu’utilise un projet est votre décision : `sf agents shell-guard warn` fait avertir l’agent sans refuser (la demande de permission propre à l’hôte
s’applique toujours), et `sf agents shell-guard off` cesse de lire la forme d’une ligne. Le refus d’une échappatoire, d’un label de nature et d’une fusion déléguée vaut dans tous les modes. Claude
Code ne demande rien pour `git commit -m "$(cat <<'EOF' … EOF)"` ni pour `gh pr create --body "$(cat <<'EOF' … EOF)"` avec un délimiteur entre apostrophes (mesuré sur 2.1.325) : le hook laisse donc
ces deux formes tranquilles sur Claude Code ; sur Codex, et pour toute autre commande, le texte passe par un fichier (`git commit -F <fichier>`, `--body-file <fichier>`). Le détail, le tableau des
constructions et la mesure sont dans [`sf agents guard`](/fr/cli/sf-agents#une-ligne-de-shell-qui-n-est-pas-une-commande-simple).

Le hook est un garde-corps contre le chemin ordinaire que les refus enseignaient, pas une frontière de sécurité : il lit la commande que l’agent a écrite, ne couvre que l’outil Bash, et laisse passer
en cas d’échec (pas de CLI, un CLI ancien ou une charge qu’il ne sait pas lire laisse l’appel passer). `sf status` le dit sur sa ligne `routing:` (`guard enforced`, `guard declared`,
`guard hook missing`…) et avertit quand le hook ne peut pas fonctionner. Claude Code lit ses réglages au démarrage d’une session : une session en cours garde ses anciens hooks jusqu’à son redémarrage.
Codex n’exécute un hook de projet que lorsque la couche `.codex/` et le hook sont approuvés : après `sf update`, relisez et approuvez le garde avec `/hooks`. Voir
[`sf agents guard`](/fr/cli/sf-agents#le-hook-de-garde).

## Continuer

- [Référence du workflow équipe à 7 statuts](/fr/workflow/7-status-system)
- [Système de complexité](/fr/workflow/complexity-system)
- [Intégration GitHub Projects](/fr/workflow/github-integration)
- [Connecter vos outils](/fr/features/your-tools)
- [Configuration par CLI ou agent](/fr/getting-started/setup-paths)
