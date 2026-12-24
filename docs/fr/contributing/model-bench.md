# Banc de rejeu des modèles

Un outil de mainteneur qui mesure quel modèle livre le mieux un ticket, sur de vrais tickets que ce dépôt a déjà corrigés. Il apporte des preuves à la grille de routage (ticket #934) ; il ne la
modifie jamais. Il vit dans `tests/bench/`, se lance avec `npm run bench` et n'est **jamais livré** dans le paquet npm (cette page l'est : c'est de la documentation).

## Ce qu'il mesure

Chaque run confie à un modèle un ticket de ce dépôt, dans une copie du code telle qu'elle était la veille du correctif, et le laisse travailler avec quelques outils. Le run est ensuite noté par les
tests que le vrai correctif a livrés, que le modèle n'a jamais vus. Une tâche est **réussie** quand :

- les tests notés passent (et au moins autant de tests ont tourné que dans le run du correctif : un spec qui n'exécute aucun test ne prouve rien) ;
- le modèle est resté dans les fichiers que concerne le ticket ;
- les copies miroirs d'un fichier (un script de skill existe en trois exemplaires dans ce dépôt) concordent ;
- il n'a introduit aucune erreur de type dans un fichier qu'il a modifié. Le lint est enregistré et jamais exigé.

Le chiffre à lire est le **coût par tâche réussie** : ce qu'un candidat a dépensé sur tous ses runs, échecs et erreurs compris, divisé par le nombre de tâches réussies, avec le **temps réel par tâche
réussie** à côté. Le coût d'une tentative n'est montré que pour mettre le premier en perspective : un modèle cinq fois moins cher par tentative qui réussit quatre fois moins souvent n'est pas moins
cher.

Un candidat est un modèle à un niveau d'effort : `claude-sonnet-5-6@high`. L'identifiant exact du modèle qui a répondu est enregistré pour chaque run, et un run servi par un autre modèle que celui
demandé (un repli) reste dans le registre et n'est jamais compté.

## Le corpus

Douze tickets, quatre modifications ciblées et huit corrections de bug, dans `tests/bench/tasks/<ticket>.json` : #562, #834, #838, #839, #866, #882, #890, #895, #903, #913, #914 et #920. Chaque
fichier contient le texte du ticket, les messages que ses tests figent (énoncés dans le prompt, pour qu'un modèle ne soit pas noté sur une formulation qu'il ne pouvait pas connaître), les tests qui le
notent, les fichiers que le modèle peut changer et les commits avant et après le correctif. Pour chacun, `npm run bench -- verify` contrôle que les tests notés **échouent** au commit précédant le
correctif et **passent** au correctif, et l'enregistre dans le fichier.

`verify` a besoin de l'historique de ces commits : il tourne sur un clone complet. Un clone superficiel, comme celui de la CI, n'en contient rien, et les specs qui lisent cet historique se sautent
d'elles-mêmes.

## Le lancer

Il faut macOS ou Linux, Claude Code 2.1.285 ou plus récent connecté avec votre **abonnement** (les runs l'utilisent, pas une clé d'API) et `npm ci`. Rien n'est appelé avant que vous ne tapiez `run`.

```bash
npm run bench -- list                       # le corpus
npm run bench -- verify                     # gratuit : les tests échouent avant chaque correctif et passent après
npm run bench -- plan --candidates <spec> --budget 40   # gratuit : prévol, les runs dans l'ordre, ce qu'ils peuvent coûter
npm run bench -- run  --candidates <spec> --budget 40   # consomme votre abonnement
npm run bench -- report .bench/<id du run>  # reconstruit le rapport depuis un registre
```

`--candidates` est une liste séparée par des virgules de `model@effort` ou `model@effort:plafond`, où le plafond est le maximum qu'un run peut dépenser (`--run-cap`, 2,00 par défaut, s'applique à un
candidat qui n'en a pas). Les autres options : `--tasks 890,903` (par défaut : tout le corpus), `--max-turns` (40), `--timeout-min` (20, une limite de temps réel qui termine tout le groupe de
processus), `--auth login|token` (voir plus bas), `--claude <chemin>` (l'exécutable) et `--out <dossier>` (par défaut `.bench/<id du run>/`).

La première calibration compare les trois modèles Claude actuels et les deux modèles de référence de la grille :

```bash
npm run bench -- run --candidates claude-haiku-5-5@high:0.75,claude-sonnet-5-6@high:1.50,claude-opus-5-6@high:2.50,claude-sonnet-5-5@high:1.50,claude-opus-5-5@high:2.50 --budget 40
```

Faites d'abord un pilote sur deux tâches (`--tasks 890,903 --budget 10`) : il montre le coût réel d'un run, que cette page ne peut qu'estimer, et prouve l'isolation sur votre machine pour quelques
dollars.

**Estimation, pas mesure.** Aux prix catalogue, un run d'environ 25 tours coûte à peu près 0,05 $ sur Haiku, 0,50 $ sur Sonnet et 0,90 $ sur Opus : environ 3 $ pour une tâche sur les cinq candidats,
donc 30 à 45 $ pour les douze, et trois à six heures puisque les runs sont séquentiels. Le budget arrête le tout à 40 $ quel que soit le chiffre réel : avec la réserve, un run des dernières tâches
peut être refusé alors qu'il reste 3 $ ou moins, et ces runs sont alors enregistrés comme non faits.

## Le budget

`--budget` est un plafond strict, obligatoire, contrôlé avant **chaque** run contre le plafond propre à ce run. Claude Code compare sa dépense à `--max-budget-usd` après l'arrivée d'une réponse : un
run peut donc dépasser son plafond du coût d'une réponse (« Budget headroom » dans la documentation de Claude Code). Le banc garde donc une réserve de 25 % du plafond : un run ne démarre que si
l'argent déjà dépensé, son plafond et cette réserve tiennent dans le budget. Le premier run qui n'y tient pas termine le banc, et **chaque run non fait est une ligne du registre** (`skipped-budget`,
avec sa raison). Rien n'est rejoué : un run échoué est une ligne échouée et son coût compte.

L'ordre est une tâche sur chaque candidat avant la tâche suivante : un banc interrompu tôt garde donc des lignes comparables. Les propositions n'utilisent que les tâches que tous les candidats ont
passées.

Les montants sont le `total_cost_usd` de Claude Code : une **estimation au prix catalogue**, pas une facture. Un abonnement n'est pas facturé au jeton. Le banc s'arrête si l'hôte ne rapporte aucun
coût pour un run terminé normalement, ou facture un modèle autrement qu'au prix catalogue, car le budget ne pourrait plus être tenu. Un run interrompu sans résultat est compté à son plafond.

## Comment un run est isolé

Un run ne doit lire ni le dépôt, ni l'historique du correctif, ni votre configuration, ni votre réseau, et ne doit rien modifier hors de son dossier. C'est organisé, puis prouvé.

- **L'espace de travail est un export, pas un worktree.** `git archive` écrit l'arbre du commit précédant le correctif dans un dossier du répertoire temporaire du système, hors du dépôt, et `git init`
  en fait un dépôt à un seul commit, sans remote ni alternates. Un worktree lié partage la base d'objets : le commit du correctif serait à un `git log --all` ; ici il n'est pas dans l'espace de
  travail du tout. Le dossier est supprimé à la fin du run. Les fichiers de configuration d'agent (`.claude/settings.json`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, règles, agents, commandes) ne sont
  pas exportés, et les hooks git sont désactivés. `node_modules` est copié (en copie sur écriture quand le système de fichiers le permet), jamais lié.
- **Les tests notés ne sont pas dans l'espace de travail.** Ils sont copiés depuis le commit du correctif après le run. L'outillage de test (`jest.config.js`, `package.json`, `tsconfig.json`, les
  global setups) est restauré depuis la base avant la notation si le modèle l'a modifié.
- **L'environnement est une liste blanche.** Un run reçoit `HOME`, `USER`, `LANG` et les variables qui neutralisent la personnalisation, et rien d'autre : ni `GH_TOKEN`, `GITHUB_TOKEN`,
  `SSH_AUTH_SOCK`, `ANTHROPIC_API_KEY` (elle remplacerait l'abonnement), ni `CLAUDE_CODE_EFFORT_LEVEL` (il écraserait `--effort`). Le prévol liste celles que votre shell possède et dit qu'elles ne
  sont pas transmises.
- **Claude Code est lancé avec** `--safe-mode`, `--setting-sources project` (vos réglages utilisateur ne sont pas lus), `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`,
  `--disable-slash-commands`, `--no-session-persistence`, `--permission-mode dontAsk --permission-prompts none`, six outils natifs (`Bash`, `Edit`, `Glob`, `Grep`, `Read`, `Write`) et un fichier
  `--settings` qui active le bac à sable de l'OS sans aucun hôte réseau autorisé, refuse les lectures et écritures hors de l'espace de travail, masque le checkout du dépôt et son `.git`, et refuse
  `git push`, `gh`, `curl` et leurs semblables. `--bare` n'est pas utilisé : il ne lit que `ANTHROPIC_API_KEY`. Chaque option, réglage et variable est citée dans `tests/bench/adapters/claude.ts` avec
  la page de la documentation de Claude Code dont elle provient, et le prévol contrôle chaque option contre `claude --help`. `--max-turns` est documentée et absente de `--help` ; c'est la seule
  exception.
- **La session rapporte ce qu'elle a chargé, avant sa première requête.** L'événement `system/init` doit montrer : l'espace de travail comme dossier courant, `dontAsk`, aucun serveur MCP, aucun
  plugin, aucun skill, aucun outil au-delà des six, le modèle demandé, une source d'identifiants qui n'est pas une clé d'API, et une version d'au moins 2.1.285. Tout événement de hook, ou tout écart,
  termine le groupe de processus avant qu'il ne dépense quoi que ce soit, enregistre le run comme `isolation-failed` et **arrête le banc** : une isolation qui ne peut pas être prouvée arrête le run au
  lieu de continuer.

`--auth token` est le mode le plus strict : avec `CLAUDE_CODE_OAUTH_TOKEN` (issu de `claude setup-token`, un jeton d'abonnement), le run reçoit un `HOME` et un `CLAUDE_CONFIG_DIR` privés ; votre
configuration globale, votre mémoire et vos fichiers de shell ne sont pas sur la machine qu'il voit. Le mode par défaut, `login`, garde votre `HOME` pour la connexion à l'abonnement.

## Lire le rapport

`.bench/<id du run>/report.md` contient un tableau par candidat (notés, réussis, taux de réussite avec son intervalle de Wilson à 95 %, estimation dépensée, **coût par tâche réussie**, coût par
tentative, temps réel par tâche réussie et run médian), le même par type de tâche, une ligne par tâche, les runs non faits et pourquoi, et les runs qui ne se sont pas terminés. `ledger.jsonl` a une
ligne par run planifié et `transcripts/` le flux expurgé de chacun. Tout est sous `.bench/`, ignoré par git, et ne doit jamais être commité.

`proposals.json` contient, par type de tâche, le candidat que la règle de la grille (NFR-AEX-004) retiendrait : le moins cher à moins de cinq points du meilleur taux de réussite, pour au plus la
moitié de son coût par tâche réussie, avec le choix actuel de la grille à côté, les lignes de preuve, la taille d'échantillon et une confiance `low` sous huit tâches. **Rien n'applique une
proposition.** Il n'y a aucune commande `apply`, le banc n'écrit jamais dans la grille, les prix ou les agents de palier, et `applied` vaut toujours `false`. Changer la grille est un ticket à part,
avec ce fichier pour preuve.

## Limites

- **Un petit échantillon.** Douze tâches, un essai chacune, réparties en deux types. Quelques points d'écart sont du bruit : lisez les intervalles, pas les rangs.
- **Les modèles connaissent peut-être ces tickets.** Les correctifs sont de l'historique public de ce dépôt. Un modèle qui les a vus score au-dessus de son niveau réel sur eux.
- **Des estimations au prix catalogue.** Un abonnement n'est pas facturé au jeton, et les prix catalogue évoluent.
- **La notation exécute le code du modèle sans le bac à sable de l'OS,** avec la même liste blanche d'environnement, dans l'espace de travail jetable. Un modèle qui glisse du code exécuté par les
  tests l'exécute comme vous.
- **Un Claude Code qui change** peut casser une hypothèse de l'isolation. Le prévol et le rapport de session attrapent ce qu'ils couvrent ; un profil MDM ne peut pas être lu d'ici, et le rapport de
  session en est la seule preuve. Après une mise à jour, enregistrez de nouveau `claude --help` dans `tests/bench/fixtures/` et lisez la différence.
- **Un seul dépôt et deux types de tâche.** Il ne dit rien de la planification, de la revue ou des longues fonctionnalités.

## Ajouter une tâche, ou un fournisseur

Une tâche est un fichier JSON contrôlé par `tests/bench/task.schema.json`. Choisissez un correctif qui tient en un commit au-dessus de son parent, écrivez le texte du ticket tel qu'il était avant le
correctif, énoncez dans `notes` chaque message que les tests figent, et lancez `npm run bench -- verify --tasks <n> --write`. Une tâche dont les tests ne peuvent pas tourner avec les dépendances
installées est écartée. Un fournisseur est un adaptateur qui implémente `tests/bench/adapters/types.ts` ; l'adaptateur Claude Code est le seul.

## Où tournent ses tests

Les specs sont dans `src/__tests__/unit/bench/` et ne dépensent rien : `claude` est un binaire factice (`tests/bench/stub/claude-stub.cjs`) qui imprime un résultat enregistré et applique le vrai
correctif ou rien. Elles tournent avec la suite unitaire. Un spec rejoue une vraie tâche du corpus (#890) avec le vrai export et le vrai jest : il prend de 25 secondes à une minute et demie selon la
charge de la machine, donc il est hors de l'exécution par défaut et se lance à la demande, sur un clone qui a l'historique :

```bash
SF_BENCH_REAL_CORPUS=1 npx jest --selectProjects unit --testPathPattern unit/bench/replay.real-corpus
```

## Voir aussi

- [Développement](/fr/contributing/development) : le dépôt, la matrice de tests et les conventions
- [Délégation routée](/fr/guide/routed-delegation) : comment un ticket atteint un palier, et la grille que le banc éclaire
