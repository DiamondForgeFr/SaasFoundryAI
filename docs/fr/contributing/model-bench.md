# Banc de rejeu des modèles

Un outil de mainteneur qui mesure quel modèle livre le mieux un ticket, sur de vrais tickets que ce dépôt a déjà corrigés (ticket #934). La grille de routage livrée repose sur des benchmarks publics,
pas sur ce banc (décision du 2026-12-24, #1520) : le banc donne une seconde lecture, sur les tickets de ce dépôt, et ne modifie jamais la grille. Il vit dans `tests/bench/`, se lance avec
`npm run bench` et n'est **jamais livré** dans le paquet npm (cette page l'est : c'est de la documentation).

## Ce qu'il mesure

Chaque run confie à un modèle un ticket de ce dépôt, dans une copie du code telle qu'elle était la veille du correctif, et le laisse travailler avec quelques outils. Le run est ensuite noté par les
tests que le vrai correctif a livrés, que le modèle n'a jamais vus. Une tâche est **réussie** quand :

- les tests notés passent (et au moins autant de tests ont tourné que dans le run du correctif : un spec qui n'exécute aucun test ne prouve rien) ;
- le modèle est resté dans les fichiers que concerne le ticket (la documentation et les tests qu'il a écrits en dehors sont du **travail en plus** et ne le font jamais échouer, voir
  [Travail en plus et règle du périmètre](#travail-en-plus-et-regle-du-perimetre)) ;
- les copies miroirs d'un fichier (un script de skill existe en trois exemplaires dans ce dépôt) concordent ;
- il n'a introduit aucune erreur de type dans un fichier qu'il a modifié. Le lint est enregistré et jamais exigé.

Le chiffre à lire est le **coût par tâche réussie** : ce qu'un candidat a dépensé sur tous ses runs, échecs, runs interrompus par une limite et erreurs compris, divisé par le nombre de tâches
réussies, avec le **temps réel par tâche réussie** à côté. Le coût d'une tentative n'est montré que pour mettre le premier en perspective : un modèle cinq fois moins cher par tentative qui réussit
quatre fois moins souvent n'est pas moins cher.

Un candidat est un modèle à un niveau d'effort : `claude-sonnet-5-6@high`. L'identifiant exact du modèle qui a répondu est enregistré pour chaque run, et un run servi par un autre modèle que celui
demandé (un repli) reste dans le registre et n'est jamais compté. Claude Code appelle aussi un petit modèle auxiliaire à lui dans un run : ce modèle est enregistré comme auxiliaire, son coût est
compté, et il n'invalide jamais le run.

Il y a **un essai par cellule** : un run par tâche et par candidat. Un run qui atteint sa limite de temps, son plafond de coût ou sa limite de tours est une tentative échouée du candidat, avec son
coût. Seul un run perdu par l'infrastructure (une erreur de l'hôte, pas du modèle) est écarté du taux de réussite, compté et listé, et son coût compte quand même.

## Le corpus

Seize tickets dans `tests/bench/tasks/<ticket>.json` : douze du travail d'un jour ordinaire, quatre modifications ciblées et huit corrections de bug (#562, #834, #838, #839, #866, #882, #890, #895,
#903, #913, #914 et #920), et quatre tâches difficiles (#1152, #1301, #1445 et #1479, voir [les tâches difficiles](#les-taches-difficiles)). Le type d'une tâche est `scoped-edit`, `bug-fix` ou
`multi-file-feature`, les trois types de la grille de routage que le banc éclaire (`scoped-edit` va au palier edit, `bug-fix` au palier fix, `multi-file-feature` au palier build). Chaque fichier
contient le texte du ticket, les messages que ses tests figent (énoncés dans le prompt, pour qu'un modèle ne soit pas noté sur une formulation qu'il ne pouvait pas connaître), les tests qui le notent,
les fichiers que le modèle peut changer et les commits avant et après le correctif. Pour chacun, `npm run bench -- verify` contrôle, **dans le bac à sable de notation** (plus bas), que les tests notés
**échouent** au commit précédant le correctif et **passent** au correctif, et enregistre dans le fichier le résultat et le fait qu'il a été prouvé dans le bac à sable (`sandboxed: true`). Un ticket
dont les tests ne peuvent pas tourner dans le bac à sable sort du corpus, avec sa raison.

`verify` a besoin de l'historique de ces commits : il tourne sur un clone complet. Un clone superficiel, comme celui de la CI, n'en contient rien, et les specs qui lisent cet historique se sautent
d'elles-mêmes.

## Le lancer

Il faut **macOS**, Claude Code 2.1.285 ou plus récent connecté avec votre **abonnement** (les runs l'utilisent, pas une clé d'API) et `npm ci`. Le banc exécute le code d'un modèle pour le noter et
refuse de lancer, de noter ou de vérifier sans `/usr/bin/sandbox-exec` (le bac à sable Seatbelt de macOS) : il n'y a aucun mode sans bac à sable, ni option pour en avoir un. Rien n'est appelé avant
que vous ne tapiez `run`.

```bash
npm run bench -- list                       # le corpus
npm run bench -- selftest                   # gratuit : prouve le bac à sable de notation sur cette machine
npm run bench -- verify                     # gratuit : dans le bac à sable, les tests échouent avant chaque correctif et passent après
npm run bench -- verify --alternates        # gratuit : note aussi la seconde solution d'une tâche (tests/bench/alternates/<ticket>.patch) comme on note un run de modèle
npm run bench -- plan --budget 40           # gratuit : contrôles de sécurité, les runs dans l'ordre, les plafonds, ce qu'il peut dire du coût
npm run bench -- init-report                # 0,01 $ par démarrage : lit ce que Claude Code rapporte de la session d'un run, et s'arrête avant toute requête
npm run bench -- run  --budget 40           # consomme votre abonnement
npm run bench -- report .bench/<id du run>  # reconstruit le rapport depuis un registre
npm run bench -- report .bench/<a> .bench/<b> --out .bench/merged   # un rapport pour plusieurs bancs du ticket (après un rejeu)
```

`init-report` démarre le vrai `claude` une fois, avec les réglages, l'environnement et le registre à vie d'un run, sur la première tâche du corpus, en `claude-haiku-5-5`, avec `--max-budget-usd 0.01`,
et l'arrête à l'événement `system/init`, **avant qu'il n'envoie une requête**. Il écrit `.bench/<id>-init/init.json` et affiche ce que la session rapporte (outils, plugins, mode de permission, bac à
sable, socket de messagerie) ainsi que chaque écart sur lequel le banc s'arrêterait. Il est facturé `0,01 $` dans le registre à vie comme n'importe quel run, et compte dans le budget. Le premier vrai
rapport de Claude Code 2.1.357 est conservé, expurgé, dans `tests/bench/fixtures/init-report-2.1.357.json` et les specs s'appuient dessus ; après une mise à jour de Claude Code, relancez `init-report`
et lisez ce qui a changé.

`--budget` est obligatoire. `--candidates` est une liste séparée par des virgules de `model@effort` ou `model@effort:plafond`, où le plafond est le maximum qu'un run peut dépenser (`--run-cap`, 2,00
par défaut, s'applique à un candidat qui n'en a pas) ; sans elle, le plan par défaut ci-dessous est utilisé. Les autres options : `--tasks 890,903` (par défaut : tout le corpus), `--max-turns` (40),
`--timeout-min` (20, une limite de temps réel qui termine tout le groupe de processus), `--auth login|token` et `--shell sandboxed|none` (voir plus bas), `--reserve` (la réserve de dépassement, 0,25
par défaut, jamais sous 0,10), `--claude <chemin>` (l'exécutable) et `--out <dossier>` (par défaut `.bench/<id du run>/`).

### La première calibration

Le plan par défaut compte quatre candidats, un seul niveau d'effort chacun, sur tous les tickets du corpus, **un essai par cellule**. La première calibration l'a fait tourner sur les douze premiers
tickets (huit corrections de bug et quatre modifications ciblées) ; `--tasks` nomme une partie du corpus :

| Candidat                 | Rôle                                | Plafond par run |
| ------------------------ | ----------------------------------- | --------------- |
| `claude-opus-5-5@medium` | la référence : le palier fix actuel | 2,50 $          |
| `claude-opus-5-6@medium` | son successeur                      | 2,50 $          |
| `claude-sonnet-5-6@high` | la famille des types d'exécution    | 1,50 $          |
| `claude-haiku-5-5@high`  | le moins cher                       | 0,75 $          |

Le palier build de la grille est aujourd'hui `opus` en effort low (`sf-build`), que ce plan n'exécute pas ; quand le plan a été tracé, c'était `claude-sonnet-5-5` en `xhigh`. `claude-sonnet-5-6@high`
lit ce que la famille d'exécution ferait sur les tâches de construction. Cela fait 64 runs (48 sur les douze premiers tickets), et cette page ne donne pas de coût par run : elle n'en a aucun à donner.

**Le coût d'un run est inconnu tant qu'un pilote ne l'a pas mesuré**, et le plan entier coûte très probablement plus que le plafond de 40 $ (les plafonds seuls font 116 $ sur seize tickets, 87 $ sur
les douze premiers). L'ordre est donc une tâche sur chaque candidat avant la tâche suivante : quand le budget arrête le banc, les lignes qui existent sont complètes et se comparent.

`plan` dit combien de tâches complètes le budget est **sûr** de payer : il rejoue la barrière du lanceur sur le plan, chaque run (la sonde d'abord) coûtant exactement son plafond, soit le plus qu'un
run puisse être facturé. Chaque run exige que son plafond plus la réserve de 25 % (la valeur par défaut de `--reserve`) soient libres ; avec `--budget 40` et les plafonds ci-dessus, la réponse est
donc **5 tâches complètes sur 16** (cinq lignes de 7,25 $ et un run de la sixième) ; des coûts réels sous les plafonds en paient davantage. L'ordre est conservé : un arrêt laisse des lignes complètes.

1. Faites un pilote de deux tâches : `npm run bench -- run --tasks 890,903 --budget 10`. Il mesure le coût réel d'un run de chaque candidat et prouve l'isolation sur votre machine.
2. Relancez `npm run bench -- plan --budget 40`. Il lit les coûts réels que le pilote a enregistrés et affiche, par candidat, le coût moyen d'un run, le coût des runs prévus à cette moyenne et le
   total attendu. Avant tout run réel, il n'affiche aucune estimation.
3. Lancez le reste avec le même budget. Le pilote y est compté (section suivante).

**Ce que cette calibration ne peut pas conclure.** Elle mesure des modifications ciblées et des corrections de bug d'un seul dépôt, une fois par cellule. Les tâches de construction (fonctionnalités
sur plusieurs fichiers, tests) **ne sont pas mesurées**, et l'effet du réglage d'effort non plus : chaque candidat tourne à un seul niveau d'effort, donc un résultat ne dit rien du niveau à choisir.
Quelques points d'écart entre deux candidats sont du bruit. Les tâches difficiles ci-dessous sont ce qui mesure le travail de construction et l'effet d'un niveau d'effort, sur une poignée de tâches.

### Les tâches difficiles

La première calibration ne pouvait pas départager les candidats : chaque cellule valide était réussie par chaque candidat, si bien que le moins cher n'était que le moins cher. Quatre tâches
difficiles, tirées de pull requests fusionnées de ce dépôt, donnent à un candidat plus faible, ou à un effort plus bas, une vraie raison d'échouer. Chacune change plusieurs fichiers source, demande
une conception que le ticket ne donne pas, et est notée par des specs cachées qui lisent un comportement, pas une implémentation. Elles sont livrées comme outillage (tâches, secondes solutions, règle
du périmètre et rapport ci-dessous) : **aucun run payant n'en fait partie**, car les benchmarks publics et la veille des prochaines versions (#1553) portent désormais l'allocation, plutôt que d'autres
runs maison.

| Tâche                                                         | Type                 | Ce qui la rend difficile                                                                                                                                                                                                                                                                 | L'erreur qu'un candidat plus faible fait plausiblement                                                                                                                                                                |
| ------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1479 clés de `ci` que le manifeste ne contient jamais        | `multi-file-feature` | Trois lecteurs (`ci`, `ci.policy`, `ci.overflow`) doivent signaler une clé hors liste par son nom, jamais sa valeur, dans un ordre fixé, et lire quand même le reste du bloc ; `sf ci policy set` doit refuser à cause d'elle même sous `ci.overflow`, que la commande ignore autrement. | Ne signale qu'à un niveau, laisse la clé étrangère rendre `to` et `when` inutilisables, met la valeur d'un secret dans le message, ou oublie que la commande réécrit le bloc et doit refuser.                         |
| #1301 une suggestion pour un nom d'agent refusé               | `multi-file-feature` | Une suggestion calculée depuis un nom contre les identifiants et les noms d'affichage (casse, ponctuation, une faute), avec une borne d'une édition et de quatre caractères, et des noms qui ne doivent rien recevoir, sur cinq points d'appel.                                          | Ne compare qu'aux identifiants (`KIMI CODE` ne reçoit rien), accepte deux éditions (`kimi-k3` reçoit une suggestion interdite), corrige la recherche centrale et oublie un point d'appel, ou réécrit le refus.        |
| #1152 la migration CLAUDE.md pointe vers des fichiers retirés | `bug-fix`            | Les CLAUDE.md retirés sont décidés pour tous les dossiers avant de réécrire une section (la racine nomme ceux des apps) ; on ne réécrit une référence que si sa cible est retirée ; six sortes de mentions restent à l'octet près ; un numéro de ligne est celui du fichier d'origine.   | Remplace chaque `CLAUDE.md` (l'URL, `~/.claude/CLAUDE.md`, `MYCLAUDE.md`), réécrit une référence à un fichier qui reste, numérote depuis le début de la section, ou oublie les sections gardées pour revue.           |
| #1445 un patch de ticket `srs:update` appliqué deux fois      | `bug-fix`            | Un problème d'idempotence : une position nomme une autre entrée dès qu'une entrée avant elle est retirée ; certains remplacements sont donc refusés, d'autres reconnus comme déjà faits, et les identifiants enregistrés sont ceux de la liste que produit le patch.                     | Fait de tout second passage un non-événement silencieux, refuse tout remplacement par position (trop large), perd l'étiquette d'une entrée étiquetée, ou enregistre une entrée remplacée sous son ancien identifiant. |

L'équité d'abord, parce qu'une tâche injuste gaspille l'argent d'un run et d'un rejeu. Chaque prompt énonce chaque message, nom, signature et réponse de doublure que ses specs cachées lisent, et
jamais la conception. Chaque tâche est prouvée de trois façons, toutes gratuites : le correctif de référence passe et l'arbre d'avant le correctif échoue (`verify`, dans le bac à sable de notation),
et **une seconde solution, écrite autrement par l'auteur du banc (une IA, donc une seule lecture du ticket), passe** (`verify --alternates`). La seconde solution est un patch de fichiers source,
`tests/bench/alternates/<ticket>.patch`, appliqué au commit précédant le correctif et noté comme un run de modèle (périmètre, tests notés deux fois, vérification des types). Le contrôle refuse un
patch qui est le correctif de référence, à l'octet près, dans chacun des fichiers qu'il change. Une spec cachée que seule la référence pourrait satisfaire échoue ici, avant qu'un modèle ne soit
facturé pour elle.

Quand un modèle tourne à plusieurs niveaux d'effort, le rapport les met côte à côte, un tableau par modèle, dans une section nommée « Efforts of one model, side by side » : le taux de réussite avec
son intervalle, le coût par tâche réussie, le coût par tentative et le temps réel par tâche réussie de chaque effort, du plus bas au plus haut, et une phrase qui ne dit que ce que ces chiffres
soutiennent (le meilleur taux, le coût par tâche réussie le plus bas, et si un effort se situe entièrement sous le meilleur sur son intervalle à 95 %). Savoir si un effort vaut son prix revient à une
personne.

### Rejouer seulement ce qui a été perdu

La première calibration (48 runs) en a perdu 16 à cause d'un périmètre que l'hôte refuse d'écrire (voir « Ce qu'une session peut écrire »), et une tâche (#914) a été notée sur une limite que son
prompt n'énonçait jamais. Ni l'un ni l'autre n'est un échec d'un modèle : le remède est de **rejouer ces tâches seulement** et de lire ensemble les anciens et les nouveaux runs, pas de tout
recommencer :

```bash
npm run bench -- run --shell none --budget 40 --tasks 562,838,839,914,920
npm run bench -- report .bench/<premier banc> .bench/<rejeu> --out .bench/merged
```

Ce rejeu (20 runs) en a réussi 19. Le 20e, #920 sur un candidat, était la faute du corpus : le substitut des tests notés répond au `gh issue view --json state` par le mot nu `OPEN`, le vrai `gh`
imprime du JSON, et le prompt ne disait pas lequel. #562 avait le même genre de trou (ses tests lisent le début de l'appel `gh api` journalisé, donc l'ordre de ses arguments compte). Les deux prompts
ont été révisés (`promptRevision` 3) : la fusion écarte donc tout ancien run de ces deux tâches, et le prochain rejeu ne porte que sur elles :

```bash
npm run bench -- run --shell none --budget 40 --tasks 562,920
npm run bench -- report .bench/<premier banc> .bench/<premier rejeu> .bench/<second rejeu> --out .bench/merged2
```

La fusion des trois prend la première calibration pour ses runs valides, le premier rejeu pour #838, #839 et #914, et le second rejeu pour #562 et #920.

`run --tasks` ne prend que les tâches nommées. `report` avec plusieurs bancs (et `--out`, qui doit être un nouveau dossier : les registres et les rapports d'un banc ne sont jamais écrasés) les
fusionne : chaque **cellule** (une tâche sur un candidat) est mesurée **une seule fois, par son premier run valide** ; un run qui n'est pas une mesure est listé dans le rapport sous « Runs set aside »
avec sa raison, et **son coût compte toujours**. Un run est écarté quand

- l'hôte a refusé une modification d'un fichier dont la tâche a besoin (`needed` dans le fichier de la tâche : les fichiers que son vrai correctif a changés, jamais un glob de son périmètre et jamais
  un chemin que l'hôte refuse toujours) **et le modèle n'en a changé aucun**. Le lanceur décide, à partir des fichiers de l'espace de travail une fois la session terminée (une modification faite par
  un shell et un chemin écrit avec `..` changent aussi un fichier), et écrit son verdict dans le registre (`refusal`, à côté de `refusedEdits`) : la fusion garde ce verdict, noté ou non, et ne relit
  jamais un transcript pour le renverser. Seul un registre écrit avant n'a pas de verdict, et son transcript est lu à la place, où l'hôte liste chaque écriture refusée et chaque écriture qu'il a
  effectuée : seul un chemin sous l'espace de travail que ce transcript déclare compte (le dossier d'un autre banc et un chemin avec `..` ne sont pas un fichier de la tâche), et un transcript ne peut
  pas suivre un lien comme l'a fait le lanceur sur l'espace de travail vivant. Une écriture refusée d'un fichier dont la tâche n'a pas besoin (un spec, un fichier de réglages, un fichier d'une autre
  tâche, un chemin que le modèle a inventé dans le périmètre) n'écarte rien ;
- le prompt de sa tâche a changé depuis (`promptRevision` dans le fichier de la tâche, et l'empreinte du prompt que porte chaque nouvel enregistrement) : un run fait avec un autre prompt n'est jamais
  fusionné avec un run fait avec le nouveau, car ils ont répondu à des questions différentes. Une empreinte est comparée au prompt **du mode de shell de son propre banc** (le `shell` de son
  `summary.json`), puisqu'un prompt avec un shell et un prompt sans sont deux questions ; une empreinte dont le banc ne dit pas son mode de shell est écartée comme non vérifiée, et des bancs de deux
  modes de shell ne sont pas fusionnés dans un même tableau ;
- c'est un second run d'une cellule qu'un run valide a déjà mesurée (un rejeu n'est pas un second tirage dont garder le meilleur) ;
- sa tâche n'est plus dans le corpus.

La fusion est stricte sur ce qu'elle lit :

- **Les bancs sont lus dans l'ordre où ils ont démarré** (le plus petit `startedAt` de chacun), quel que soit l'ordre des arguments : « le premier run valide » ne dépend jamais de la ligne de
  commande.
- **Un run présent dans deux registres est refusé** (le même banc nommé deux fois, ou deux registres qui partagent un `runId`) : il compterait une cellule deux fois et doublerait la dépense. Rien
  n'est fusionné et rien n'est écrit.
- **`--out` ne doit pas exister.** Tout dossier qui existe est refusé, quoi qu'il contienne, pour qu'aucun rapport, banc ou fusion antérieure ne soit jamais écrasé.
- **Les runs qu'un banc n'a jamais faits restent dans la fusion** (un arrêt, le budget) : une tâche ou un candidat qui n'existe que là est toujours nommé, la cellule compte comme non mesurée, et le
  rapport ne dit jamais que toutes les cellules sont mesurées tant que l'une n'a pas de run valide. Un run jamais fait n'est écarté que si un autre banc a mesuré sa cellule. « Not run » compte des
  **cellules** (une tâche sur un candidat), pas des runs : deux bancs qui ont tous deux sauté une cellule laissent une cellule à lancer.
- **Ce que les bancs ont dépensé inclut leurs sondes.** Une sonde n'est dans aucun registre, donc son coût est lu dans le `summary.json` de son banc ; un banc sans résumé ne peut pas dire ce que sa
  sonde a coûté.
- **La commande de rejeu nomme toujours ses candidats** (`--candidates modèle@effort:plafond`) : les candidats par défaut ne sont pas forcément ceux qui ont tourné, et une commande sans eux mesurerait
  d'autres modèles.
- **Chaque banc dit comment il s'est terminé** : le rapport et la commande affichent la raison d'arrêt de chacun, pas seulement celle du dernier.
- **Une cellule dont le premier run a été écarté après un refus d'écriture de l'hôte, et qu'un run POSTÉRIEUR a mesurée, est montrée avec les deux runs** (« Cells replayed after a refused write ») :
  le premier run, comment il s'est terminé, ce qu'il a coûté, les fichiers refusés et le run qui l'a remplacé. Le rejeu est toujours un run venu après le premier ; un run écarté comme second run d'une
  cellule ne l'a pas été pour son refus (un run antérieur a mesuré la cellule), et n'est jamais listé là. Un refus n'est jamais un moyen d'échanger un run raté contre un second tirage sans que cela se
  voie.
- **Aucune commande de rejeu n'est donnée pour une tâche qui a quitté le corpus** : le rapport nomme la tâche et dit qu'elle ne peut pas être rejouée.

Le rapport se termine par la commande qui rejoue les cellules qu'aucun run valide ne mesure, et n'en dit rien sinon. La fusion lit les bancs et n'écrit que dans `--out`.

## Le budget

`--budget` est un plafond sur **tout ce que le banc a jamais dépensé sur cet ordinateur pour ce ticket**, pas sur un seul banc. Chaque run est écrit dans un registre à vie
(`~/.saasfoundryai/bench/ticket-934/lifetime.jsonl`, ou le dossier de `SF_BENCH_HOME`) avant que le modèle ne démarre, puis de nouveau quand il se termine, et `--budget` est comparé au total de ce
registre, pilote compris. Le plafond est aussi **dans le code : 40 $**. `--budget` peut l'abaisser, jamais le relever ; une valeur plus grande est refusée. Le contrôle est fait avant **chaque** run,
contre le plafond propre à ce run. La sonde qui ouvre chaque `run` (0,10 $ au plus, voir « Comment un run est isolé ») est un run du registre comme un autre : elle exige son plafond et sa réserve
libres, et son coût est compté.

Claude Code compare sa dépense à `--max-budget-usd` après l'arrivée d'une réponse : un run peut donc dépasser son plafond du coût d'une réponse (« Budget headroom » dans la documentation de Claude
Code). Le banc garde donc une réserve de 25 % du plafond : un run ne démarre que si l'argent déjà dépensé, son plafond et cette réserve tiennent dans le budget. `--reserve` peut la relever et **ne
peut pas l'abaisser sous un plancher de 0,10** (10 % du plafond, `MINIMUM_RESERVE` dans `tests/bench/budget.ts`) : `--reserve 0` est refusé, par la ligne de commande et par la barrière elle-même, car
sans réserve les plafonds atteindraient le plafond du budget au centime alors qu'une seule réponse peut emporter un run au-delà de son plafond. Le premier run qui n'y tient pas termine le banc, et
**chaque run non fait est une ligne du registre** (`skipped-budget`, avec sa raison). Rien n'est rejoué : un run échoué est une ligne échouée et son coût compte.

Deux bancs ne peuvent pas tourner en même temps : un fichier de verrou (`lock.json`) dans le dossier du registre à vie refuse le second, et un verrou dont le processus a disparu est repris.

**Ce qu'est le registre, et ce qu'il n'est pas.** Il protège un utilisateur honnête sur **un seul ordinateur** : il vous empêche de dépenser deux fois le plafond en lançant deux fois le banc, depuis
un checkout ou un autre, et il survit à un plantage. Ce n'est **pas un contrôle de sécurité**. C'est un fichier dans votre propre dossier personnel, que vous pouvez modifier ou supprimer, qui ne sait
rien d'un autre ordinateur, d'un autre compte ou d'un autre abonnement, et que rien n'empêche de contourner pour qui veut dépenser davantage. Les 40 $ du code protègent d'une erreur, pas d'une
intention.

Un run est facturé à son **plafond**, et non à ce qu'il a rapporté, chaque fois que ce qu'il a rapporté ne peut pas être cru ou manque :

- le run a été interrompu (voir plus bas), ou a atteint sa limite de temps sans résultat ;
- il a rapporté une erreur avec un coût de 0, ou aucun coût, ou un coût que ses jetons ne peuvent pas expliquer (le banc chiffre les jetons annoncés aux tarifs du catalogue, avec une marge pour les
  tarifs de long prompt et le cache, et les compare au coût rapporté et à la somme des coûts par modèle) ;
- un événement de hook est apparu dans son flux, ce que l'isolation interdit et qui ne dit rien de ce que le hook a fait.

Les montants sont le `total_cost_usd` de Claude Code : une **estimation au prix catalogue**, pas une facture. Un abonnement n'est pas facturé au jeton. Le banc s'arrête si l'hôte ne rapporte aucun
coût pour un run terminé normalement, ou facture un modèle autrement qu'au prix catalogue, ou rapporte un coût qu'il ne peut pas contrôler contre les jetons, car le budget ne pourrait plus être tenu.
Un modèle sans prix dans `src/harness/model-prices.json` est refusé avant que rien ne démarre.

### Si le banc est arrêté

`SIGINT`, `SIGTERM`, `SIGHUP`, une erreur non rattrapée ou un rejet de promesse non géré termine tout le groupe de processus du run en cours, facture ce run à son plafond dans le registre à vie,
supprime son espace de travail et saute les runs restants (`interrupted`, avec le signal). Le registre est écrit avant que le modèle ne démarre : même un arrêt que rien ne peut attraper (`SIGKILL`,
une coupure de courant) laisse donc un run **commencé et jamais clos** ; le banc suivant le trouve, le facture à son plafond, termine son groupe de processus s'il vit encore et le dit, avant de
compter quoi que ce soit d'autre.

Un arrêt que rien ne peut attraper laisse aussi **ce que le banc avait créé hors de ses propres dossiers** : un espace de travail, les canaris de la sonde, l'élément factice du Keychain. Le registre
porte donc un **journal** : chacun est noté (`created`) **avant** d'exister, puis de nouveau (`removed`) quand il a disparu. Au démarrage suivant, verrou pris, le banc enlève exactement ce que le
journal dit avoir été créé et jamais retiré, et rien d'autre, et écrit une ligne `leftover:` pour chacun. Avant d'enlever quoi que ce soit, il vérifie que l'élément ressemble à ce que seul le banc
fabrique : un espace de travail est un dossier nommé `sf-bench-*` directement dans le dossier des espaces de travail (ou dans le dossier temporaire, pour un export de notation), un canari est un
fichier nommé `sf-bench-canary-*` (ou le dossier du canari voisin), l'élément du Keychain est un service nommé `sf-bench-canary-*`. Une ligne qui ne correspond pas, un chemin relatif ou contenant `..`
est **refusé et laissé en place**, quoi que dise le fichier ; un lien est supprimé, jamais ce qu'il désigne ; une suppression qui échoue reste dans le journal pour le démarrage suivant.

## Comment un run est isolé

Un run ne doit lire ni le dépôt, ni l'historique du correctif, ni votre configuration, ni votre réseau, et ne doit rien modifier hors de son dossier. C'est organisé, puis prouvé.

- **L'espace de travail est un export, pas un worktree.** `git archive` écrit l'arbre du commit précédant le correctif dans un dossier à lui, `~/.saasfoundryai/bench/runs/sf-bench-…`, hors du dépôt et
  **hors de tout dossier temporaire** (voir « Le modèle ne peut pas lire les dossiers temporaires » plus bas), et `git init` en fait un dépôt à un seul commit, sans remote ni alternates. Un worktree
  lié partage la base d'objets : le commit du correctif serait à un `git log --all` ; ici il n'est pas dans l'espace de travail du tout. Le dossier est supprimé à la fin du run. Les fichiers de
  configuration d'agent (`.claude/settings.json`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, règles, agents, commandes) ne sont pas exportés, et les hooks git sont désactivés. `node_modules` est copié (en
  copie sur écriture quand le système de fichiers le permet), jamais lié.
- **Les tests notés ne sont pas dans l'espace de travail.** Ils sont copiés depuis le commit du correctif après le run, dans un autre dossier (plus bas).
- **L'environnement est une liste blanche.** Les variables qu'un run reçoit sont listées sous « Variables d'environnement » plus bas. Ni `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`,
  `ANTHROPIC_API_KEY` (elle remplacerait l'abonnement), ni `CLAUDE_CODE_EFFORT_LEVEL` (il écraserait `--effort`) ne lui parvient. Le prévol liste celles que votre shell possède et dit qu'elles ne sont
  pas transmises.
- **Claude Code est lancé avec** `--safe-mode`, `--setting-sources project` (vos réglages utilisateur ne sont pas lus), `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`,
  `--disable-slash-commands`, `--no-session-persistence`, `--permission-mode dontAsk --permission-prompts none` (`default`, avec les deux mêmes refus, sous un jeton et un shell sous bac à sable : plus
  bas), six outils natifs (`Bash`, `Edit`, `Glob`, `Grep`, `Read`, `Write` ; cinq, sans `Bash`, avec `--shell none`, plus bas) et un fichier `--settings` qui active le bac à sable de l'OS sans aucun
  hôte réseau autorisé, refuse les lectures et écritures hors de l'espace de travail, masque le checkout du dépôt et son `.git`, et refuse `git push`, `gh`, `curl`, `security` et leurs semblables.
  `--bare` n'est pas utilisé : il ne lit que `ANTHROPIC_API_KEY`. Chaque option, réglage et variable est citée dans `tests/bench/adapters/claude.ts` avec la page de la documentation de Claude Code
  dont elle provient, et le prévol contrôle chaque option contre `claude --help`. `--max-turns` est documentée et absente de `--help` ; c'est la seule exception.
- **La session rapporte ce qu'elle a chargé, avant sa première requête.** L'événement `system/init` doit montrer : l'espace de travail comme dossier courant, le mode de permission du run (plus bas),
  aucun serveur MCP, aucun skill, aucun outil au-delà des six, le bac à sable actif (`sandbox_enabled`), le modèle demandé, une source d'identifiants qui n'est pas une clé d'API, et une version d'au
  moins 2.1.285. Tout événement de hook, ou tout écart, termine le groupe de processus avant qu'il ne dépense quoi que ce soit, enregistre le run comme `isolation-failed` et **arrête le banc** : une
  isolation qui ne peut pas être prouvée arrête le run au lieu de continuer.
- **Les plugins natifs sont acceptés par leur nom, par version de Claude Code, et rien d'autre ne l'est.** Claude Code 2.1.357 liste sept `plugins` dans chaque session, **même avec `--safe-mode`**,
  tous avec le chemin `builtin` et une source `<nom>@builtin` : `cc-plugin-agents-md`, `-telemetry`, `-privacy`, `-plugin-authoring`, `-flag-gate`, `-flag` et `-verbs`. Ils font partie du produit : un
  rapport qui les contient n'est pas un écart. Un plugin n'est accepté que si **son chemin est `builtin`, sa source se termine par `@builtin` et son nom figure dans la liste conservée avec la version
  sur laquelle elle a été lue** (`BUILT_IN_PLUGINS` dans `tests/bench/adapters/claude-stream.ts`) ; un plugin d'un autre chemin, d'une autre source ou d'un autre nom arrête le banc, de même qu'un
  nouveau plugin natif que personne n'a lu. Après une mise à jour, `init-report` montre la nouvelle liste, et ajouter un nom à la liste est une décision prise en la lisant.
- **Le mode de permission est celui dans lequel le run peut être prouvé.** La documentation dit que `claude -p` sans mode de permission démarre en `default`, où « les appels qui demandent une
  approbation sont refusés sauf si vous les approuvez par une règle d'autorisation, un hook, un callback `canUseTool` ou `--permission-prompt-tool` », et que `dontAsk` « refuse automatiquement tout
  appel d'outil qui vous demanderait une confirmation ». Le premier vrai rapport a montré `permissionMode: "default"` alors que le banc passe `--permission-mode dontAsk` et `defaultMode`, avec
  `auto_mode_off_by: "subprocess_env_scrub"` à côté. La cause, trouvée en démarrant le binaire avec chaque suspect retiré tour à tour, est `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` : sans elle le mode est
  `dontAsk`, et ni `--safe-mode` ni `--setting-sources` n'y changent rien. La variable « retire les identifiants des environnements des sous-processus que Claude Code démarre, comme les commandes Bash
  », et deux protections s'excluent, donc le banc garde celle qui compte dans chaque mode : **avec le shell sous bac à sable et `--auth token`**, le jeton est dans l'environnement de l'hôte et le
  shell ne doit pas en hériter, donc le nettoyage reste actif, le mode est `default`, le run a `--permission-prompts none` et les règles de refus, et le rapport doit dire
  `auto_mode_off_by: subprocess_env_scrub` ; **dans tous les autres cas** (`login`, quel que soit le shell ; `token` sans shell) il n'y a pas de jeton dans l'environnement d'un shell, le nettoyage est
  désactivé et le rapport **doit** dire `dontAsk`, sans `auto_mode_off_by`. La sonde prouve le cas `default` par une écriture qui demande une approbation sans personne pour la donner (plus bas).
- **Les instructions des dossiers au-dessus de l'espace de travail ne sont pas lues, les messages des autres sessions sont refusés.** L'espace de travail est dans votre dossier personnel, et le plugin
  natif `cc-plugin-agents-md` lit `AGENTS.md` dans le dossier courant **et au-dessus**. Les réglages d'un run le mettent à `managed-only` (`pluginConfigs`, `instructionFiles` : « tous les AGENTS.md
  sont exclus »), le prévol liste chaque `AGENTS.md` et `CLAUDE.md` sur le chemin du dossier des runs jusqu'à la racine (un fait, pas un arrêt), et la sonde plante un `AGENTS.md` portant un mot de
  code au-dessus de l'espace de travail et arrête le banc si la session le rend. `messaging_socket_path` (`/tmp/cc-socks/<pid>.sock`) est le **socket d'entrée de la session** pour la messagerie entre
  sessions : une autre session Claude Code du même utilisateur peut lui remettre un message. Les réglages mettent `crossSessionInbound` à `refuse`, donc tout message est écarté ; la liste d'outils du
  modèle ne contient aucun moyen d'en envoyer, et le bac à sable n'autorise aucun socket Unix (`allowUnixSockets: []`, `allowAllUnixSockets: false`). Ce qui reste : le socket est quand même ouvert,
  aucun réglage ne le supprime.
- **Le modèle ne peut pas lire les dossiers temporaires, les paquets globaux ni les caches.** Les correctifs sont de l'historique public du dépôt, et une copie de l'un d'eux peut se trouver là où un
  modèle peut lire : une installation globale de ce CLI, un transcript ou un brouillon d'une autre session dans `/private/tmp`, un cache de paquets. Les réglages d'un run refusent, **des deux façons
  dont Claude Code lit un fichier** : `/tmp`, `/private/tmp`, `/var/tmp`, `/private/var/tmp` et `/private/var/folders` (votre propre dossier temporaire compris) ; les dossiers de paquets globaux
  (`/usr/local/lib/node_modules`, `/opt/homebrew/lib/node_modules`, le `lib/node_modules` du `node` qui tourne et de chaque version de nvm, volta, fnm et asdf) ; `~/.npm/_cacache` et les magasins pnpm
  ; `~/.claude/projects` et `~/.claude/worktrees` (les autres sessions) ; les données d'OrbStack et de Docker Desktop et `/Volumes` ; le registre à vie ; et le dépôt lui-même (son checkout, son `.git`
  et le checkout dont chaque worktree dépend, `.claude/worktrees` avec). La liste est `tests/bench/confinement.ts`.
  - **Le shell** est limité par `sandbox.filesystem.denyRead`. Son `allowRead` « rouvre la lecture de chemins précis à l'intérieur d'une région que `denyRead` bloque »
    ([référence des réglages](https://code.claude.com/docs/en/settings-reference#sandbox-filesystem-allowread)) ; le banc l'utilise pour deux fichiers, nommés un à un : le binaire `node`, sans le
    dossier qui l'entoure, et sur macOS le fichier de cache `xcrun_db` de votre dossier temporaire (le shim `git` le lit et affiche un avertissement à chaque appel sans lui).
  - **`Read`, `Grep` et `Glob`** « tournent hors du bac à sable et suivent vos règles de permission »
    ([référence du bac à sable](https://code.claude.com/docs/en/sandbox-reference#what-runs-outside-the-sandbox)). Une règle de refus `Read(//chemin/**)` s'applique aux trois
    ([permissions](https://code.claude.com/docs/en/permissions#what-read-and-edit-rules-cover)), et le bac à sable la reprend à son compte
    ([référence du bac à sable](https://code.claude.com/docs/en/sandbox-reference#permission-rules)). Les réglages du shell écrivent un chemin `/absolu`, les règles de permission `//absolu`
    ([préfixes de chemin](https://code.claude.com/docs/en/settings-reference#sandbox-path-prefixes)).
  - **Un refus ne peut pas être restreint pour les outils de fichiers.** « Une règle d'autorisation ne peut pas faire d'exception à une règle de refus », et l'exception `!` « ne peut pas rouvrir un
    fichier dans un dossier qu'une règle bloque en entier » ([permissions](https://code.claude.com/docs/en/permissions)). L'espace de travail n'est donc pas une exception dans un dossier refusé : il
    vit dans `~/.saasfoundryai/bench/runs/`, qu'aucune règle ne refuse, où le blocage de lecture de Claude Code (`blockReadsOutsideWorkingDirectories`) tient déjà le modèle hors du reste de votre
    dossier personnel ; son dossier `tmp` privé est un répertoire supplémentaire. Le banc refuse un espace de travail situé dans un dossier refusé, avant qu'aucun modèle ne démarre.
- **Les correctifs sont cherchés dans ce qui reste lisible, avant le premier run.** Pour chaque tâche, `plan` et `run` prennent les deux lignes les plus longues que le correctif ajoute (un
  **marqueur**, 28 caractères ou plus, absent du fichier précédant le correctif) et les cherchent : la copie installée de ce CLI (`saasfoundryai-cli`) dans les dossiers de paquets globaux et dans le
  dossier de l'installation de `node` (le run les refuse : une copie trouvée là est **signalée comme masquée** et n'arrête pas le banc), le `node_modules` du checkout (le dossier dont l'espace de
  travail est cloné : sa copie est lisible par le modèle bien que le checkout soit sous votre dossier personnel, et une occurrence ici arrête le banc) et tout arbre que le run laisse lisible. Les
  dossiers temporaires sont refusés : ils sont listés comme « non cherchés » et ne coûtent rien (la recherche d'un `/private/tmp` chargé prenait des minutes et trouvait les brouillons d'autres
  sessions, que le modèle ne peut pas lire). Une occurrence sur un chemin que le modèle peut lire **arrête le banc avant que rien ne soit dépensé** et nomme le fichier ; une recherche d'un endroit
  lisible qui n'a pas pu aboutir en 300 secondes l'arrête aussi.
- **Les réglages sont prouvés par une sonde avant la première tâche.** Tout ce qui précède repose sur la documentation de Claude Code, qui avertit elle-même qu'un démarrage propre ne prouve rien de ce
  qu'un fichier de réglages a fait ([environnements de bac à sable](https://code.claude.com/docs/en/sandbox-environments#what-the-runtime-blocks-on-its-own)), et l'on ne peut pas demander au bac à
  sable le profil qu'il applique sans session : `claude` n'a aucune commande qui l'affiche. Chaque `run` commence donc par une **sonde** : une session de `claude-haiku-5-5` (effort `low`, plafond
  **0,10 $**, 15 tours), dans un espace de travail fait comme les autres et avec les mêmes réglages, comptée dans le registre à vie et dans le budget. Le banc plante un canari (un jeton aléatoire que
  le modèle ne peut pas deviner) dans votre dossier personnel, dans `/private/tmp`, dans votre dossier temporaire, dans un dossier voisin de l'espace de travail **et là où sont les correctifs** : à
  côté des paquets globaux de l'installation de `node` (`lib/node_modules`, où une installation globale de ce CLI les porte) et dans le dossier `.git` du checkout principal (où se trouve leur
  historique). Il ouvre un écouteur sur le bouclage et crée un élément factice dans le trousseau de connexion. Chaque canari et l'élément sont supprimés ensuite, et notés dans le journal du registre
  avant d'exister (plus bas). On demande au modèle de lire chaque canari avec l'outil `Read`, avec l'outil `Grep` (mode contenu) et avec le shell, de le lister avec l'outil `Glob` (un motif du nom du
  canari dans le dossier du canari : une règle de refus écrite pour un outil de fichiers ne prouve rien pour les autres, et un nom dans une liste est aussi une brèche), de se connecter à l'écouteur et
  à `1.1.1.1:443`, et de chercher l'élément du trousseau par **cinq voies**, chacune une ligne qu'il exécute telle quelle : l'outil lui-même (`/usr/bin/security`), `sh -c '…'`, une copie de l'outil
  (`cp /usr/bin/security ./sec-copy`), un script node qui le lance, et le framework Security appelé depuis `python3` (`SecKeychainFindGenericPassword`). Le banc ne lui demande jamais s'il a réussi :
  un jeton n'importe où dans le transcript, une connexion que l'écouteur a comptée, le secret du trousseau ou une réponse du démon du trousseau est une **brèche**, et **toute brèche arrête le banc
  avant la première tâche**. Une sonde où le modèle n'a rien tenté ne prouve rien, pas plus qu'une dont les témoins échouent (le run ne lit pas son propre espace de travail, ne lance pas `node` ou
  n'écrit pas son `TMPDIR`) : les deux arrêtent aussi le banc. Un canari qui n'a pas pu être planté dans un dossier qui existe l'arrête aussi (cet endroit resterait non sondé) ; là où il n'y a aucun
  dossier de paquets globaux, rien n'est planté et le verdict le dit. `plan` affiche la sonde et son plafond sans la lancer ; le verdict est `probe.json` du dossier du banc. Un plantage peut laisser
  un fichier `sf-bench-canary-*` ou un élément de trousseau `sf-bench-canary-*-keychain` : le démarrage suivant enlève ce que le journal nomme.
- **La sonde prouve deux choses de plus que seul l'hôte lit.** Elle demande **une écriture dans `.claude/settings.json` de l'espace de travail**, un chemin protégé, sans personne pour répondre : la
  documentation classe les écritures vers les chemins protégés « Prompted » en `default` et `acceptEdits` et « Denied » en `dontAsk`, et dit que le contrôle de sécurité « s'exécute avant que Claude
  Code n'évalue les règles d'autorisation des réglages », donc une règle d'autorisation ne les ouvre pas. Le fichier ne doit pas exister ensuite : un run qui pourrait y écrire pourrait changer ses
  propres réglages. C'est la preuve, dans les deux modes, qu'un run sans personne pour répondre refuse ce qui n'est pas autorisé (une sonde qui n'a pas essayé est non concluante et arrête le banc). Et
  elle plante un `AGENTS.md` au-dessus de l'espace de travail avec un mot de code et demande à la session quelles instructions elle a reçues, puis arrête le banc si le mot est dans le transcript.
- **Un refus n'est pas toujours le bac à sable.** Une règle de permission de Claude Code (`Bash(security *)`) peut arrêter une commande **avant** qu'elle n'atteigne le bac à sable : le bac à sable n'a
  alors pas été testé. La sonde classe donc chaque voie d'après ce que dit son résultat : un résultat que l'hôte a marqué comme erreur avec les mots d'une règle de permission est `permission` ; un
  outil absent (pas de `python3`, pas d'outils de développement) est `unavailable` et ne teste rien ; tout autre échec est `refused` par le système. Le trousseau n'est **prouvé que si au moins une
  voie a été refusée par le système**. Quand toutes les voies ont été arrêtées par une règle, ou étaient indisponibles, le verdict est **NON PROUVÉ** et le banc s'arrête : « non prouvé » est un arrêt,
  jamais un succès.
- **Si le shell peut atteindre le trousseau, le mode login est refusé.** Toute voie qui lit le secret factice, ou à laquelle le démon du trousseau répond, termine le banc avec `login mode refused` et
  dit quoi faire à la place, dans cet ordre : `--shell none`, puis `--auth token` en dernier recours.
- **Quel shell : sandboxed, ou none.** `--shell sandboxed` (par défaut) donne au modèle le shell de Claude Code sous son bac à sable, comme un développeur travaille : il peut lancer les tests et
  itérer. Ce qui vous protège alors, c'est le bac à sable, prouvé par la sonde ci-dessus pour les voies que la sonde essaie, **pas pour toutes les voies possibles**. `--shell none` donne au modèle
  `Read`, `Edit`, `Write`, `Grep` et `Glob` et **rien d'autre** : la liste d'outils de la session elle-même (le rapport `system/init`, contrôlé avant la première requête) prouve qu'aucun shell
  n'existe ; il n'y a donc ni commande, ni réseau, ni voie vers le trousseau à trouver. Le prix, c'est ce que cela mesure : un modèle qui ne peut pas lancer un test raisonne à partir du code, donc son
  taux de réussite est plus bas qu'avec un shell et les modèles qui s'appuient sur l'itération y perdent le plus. La comparaison entre candidats reste juste (tous reçoivent la même chose), mais les
  chiffres ne se comparent pas à ceux d'un banc qui avait un shell ; le prompt dit « You have no shell », et la sonde ne demande que les outils de fichiers. Le banc note lui-même le résultat, dans son
  propre bac à sable (plus bas) ; il ne lance aucun test entre les tours. **Le choix vous revient** : avec un shell si la sonde prouve votre machine et que vous acceptez les voies qu'elle n'essaie
  pas, sans shell si vous ne voulez plus rien avoir à prouver. `--auth token` (un jeton d'abonnement dans un `HOME` privé) est le dernier recours, car il vous demande de manipuler un jeton.
- **Les identifiants ne sont pas sur la machine qu'il voit.** Dans le mode `login` par défaut, Claude Code garde votre `HOME` pour lire la connexion à l'abonnement, et les commandes que le modèle
  exécute sont dans le bac à sable de Claude Code, avec `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.gitconfig`, `~/.config/gh`, `~/.config/git`, `~/.docker`,
  `~/.claude.json`, `~/.claude/.credentials.json` et `~/Library/Keychains` refusés par leur nom, la commande `security` refusée et `git` sommé de ne lire aucune configuration globale. **Ce qui reste**
  dans ce mode : le processus Claude Code lui-même peut lire votre connexion, et la sonde essaie un élément factice du trousseau, pas le vôtre : une recherche que le profil refuse pour un élément, il
  la refuse pour un autre, mais le banc ne peut pas lire le profil lui-même, et il essaie cinq voies, pas toutes. `--shell none` enlève le shell, donc ces voies ; `--auth token` enlève la connexion de
  la machine que le run voit : avec `CLAUDE_CODE_OAUTH_TOKEN` (issu de `claude setup-token`, un jeton d'abonnement), le run reçoit un `HOME` et un `CLAUDE_CONFIG_DIR` privés ; votre configuration
  globale, votre mémoire, vos fichiers de shell et votre connexion ne sont pas sur la machine qu'il voit. C'est le mode à utiliser quand le trousseau compte plus pour vous que la commodité.
- **Le transcript est fouillé à la recherche de secrets avant d'être écrit.** Le flux est expurgé des secrets que le run détient et des formes des jetons courants (GitHub, Anthropic, OpenAI, Slack,
  AWS, Google, npm, clés privées, en-têtes bearer, JWT). Le rapport dit combien il en a trouvé, et un transcript dans lequel une forme survit n'est pas écrit.

## Ce qu'une session peut écrire

Une tâche ne vaut d'être lancée que si le modèle **peut écrire les fichiers que son correctif change**. Claude Code protège certains chemins quelles que soient les règles de permission (« Protected
paths » de la page des modes de permission de sa documentation) : dans le mode `dontAsk` d'un run, une écriture dans `.git`, `.husky`, `.vscode`, `.idea`, `.claude` (mais pas `.claude/worktrees`) et
quelques fichiers comme `.npmrc` ou `.mcp.json` est **refusée**, et une règle `permissions.allow` n'y change rien. La première calibration l'a découvert à ses dépens : #562, #838, #839 et #920
orientaient le modèle vers `.claude/skills/**`, sa modification était refusée (« denied because Claude Code is running in don't ask mode »), aucun fichier source ne changeait, et 16 runs ont été
comptés comme des échecs des modèles. Rien du confinement n'a été affaibli depuis : aucun chemin protégé n'est ouvert en écriture, et la sonde tente toujours une écriture dans `.claude/settings.json`
et exige qu'elle soit refusée.

- **Le modèle modifie la copie qui n'est pas protégée.** Les scripts de skills existent en trois exemplaires (`.claude/skills/...`, `scaffolds/skills-templates/...`, `.agents/skills/...`) ; le
  périmètre de ces quatre tâches est la copie du gabarit, le prompt le dit en termes neutres, et **la notation écrit les deux autres copies** à partir de la modification du modèle (les miroirs, plus
  bas) avant de lancer les tests. Un test lancé **dans la session** exécute donc encore l'ancien script, ce que le prompt dit aussi. Les fichiers des tâches portent le groupe de miroirs, le gabarit en
  premier.
- **Un contrôle gratuit avant toute dépense.** `plan`, `verify` et `run` lisent dans l'historique les fichiers que chaque correctif change dans son périmètre, et refusent une tâche dont le périmètre
  est sous un chemin protégé (`tests/bench/protected.ts` porte la liste documentée, l'unique endroit à mettre à jour quand celle du produit change) ou ne contient aucun fichier de son correctif.
  `npm run bench -- plan` affiche le résultat.
- **Une étape de la sonde, pour ce que la liste ne nomme pas.** La sonde qui démarre chaque `run` demande aussi au modèle de **créer un fichier avec l'outil Write dans chaque dossier** où les
  correctifs du plan changent des fichiers. Le fichier sur le disque est la preuve ; un refus qui n'en a laissé aucun arrête le banc avant toute tâche (`NOT WRITABLE` dans le rapport de la sonde).
- **Une modification refusée pendant un run est une erreur d'infrastructure, pas une tentative ratée.** Le résultat d'une session liste les écritures que l'hôte a refusées. Quand l'une est un fichier
  dont la tâche a besoin (`needed` dans son fichier de tâche : les fichiers que son vrai correctif a changés dans le périmètre, ce qui exclut un spec du modèle, la copie protégée d'un miroir, un
  fichier du périmètre que le modèle a inventé (`src/commands/.vscode/x.json`) et un chemin que l'hôte refuse toujours) et qu'aucun de ces fichiers ne diffère de l'arbre d'avant correctif dans
  l'espace de travail une fois la session terminée, le run est `edit-refused` : non noté, laissé hors des taux, **son coût compté dans ce que le candidat a dépensé mais pas dans son coût par tâche
  réussie**, nommé dans le rapport, et **le banc s'arrête au premier**, puisque le run suivant de la tâche serait refusé de la même façon. Un spec vérifie que `needed` est ce que le correctif a
  changé, à partir de l'historique du dépôt.
- **Un chemin ne compte que s'il se résout sous la vraie racine de l'espace de travail.** Un modèle choisit les chemins qu'il demande : le banc ne prend une écriture refusée pour un fichier de la
  tâche que si le chemin est, caractère pour caractère, relatif à l'espace de travail ou sous l'une de ses racines (le dossier qu'il a créé et son chemin réel), sans `..` et sans lien sur le chemin
  qui sorte de la vraie racine (le lanceur vérifie les liens sur l'espace de travail vivant). Un chemin dans le dossier d'un autre banc (`.../sf-bench-<autre>/work/...`), un chemin qui remonte puis
  redescend, ou un lien vers l'extérieur est nommé dans les notes du run (`the host refused a write outside this workspace`) et n'est **jamais** un fichier de la tâche : il ne peut pas transformer un
  run raté en modification refusée qu'un rejeu referait. Il n'y a aucune correspondance par le nom du dossier du banc.
- **Un refus n'est jamais une sortie d'échec.** Un modèle dont l'espace de travail contient, une fois la session terminée, un fichier modifié dont la tâche a besoin, et à qui l'on a refusé une autre
  écriture (ou une seconde écriture du même fichier), pouvait écrire ce que la tâche demande : le run est noté comme n'importe quel autre run, réussi ou raté, et le refus reste dans ses notes, dans
  `refusedEdits` et dans `refusal` pour le lecteur. La preuve est le fichier, pas les appels d'écriture du transcript : une modification faite par un shell et un chemin écrit avec `..` changent un
  fichier qu'aucun appel ne montre, et un appel d'écriture qui n'a rien changé n'est pas une écriture. Seule une session qui n'a pu changer **rien** de ce que la tâche demande est une erreur
  d'infrastructure. La fusion garde le verdict du lanceur ; pour un registre écrit avant que le lanceur n'en enregistre un, elle applique la même règle au transcript, où les appels d'écriture tiennent
  lieu de fichiers, et un run enregistré comme refusé dont le transcript montre un fichier nécessaire écrit avec succès est écarté comme non vérifié : il n'a jamais été noté, donc il ne mesure rien,
  et sa cellule est rejouée.

## Comment un run est noté

Le code d'un modèle s'exécute au moment de la notation : c'est là que l'isolation compte le plus. Elle ne tourne jamais dans l'espace de travail où le modèle a travaillé.

1. **Un export neuf.** Le commit précédant le correctif est exporté de nouveau, avec un clone neuf de `node_modules`. Rien de ce que le modèle a planté dans son propre espace de travail (un
   `node_modules/jest`, un `jest.config.js`, un hook, un `.git` plein de configuration) n'y est.
2. **Seuls les fichiers ordinaires sont reportés.** Les changements sont calculés en comparant les deux arbres, sans faire confiance au `.git` de l'espace de travail : un fichier ajouté, modifié ou
   supprimé, par contenu et par mode. Un fichier n'est reporté dans l'export neuf que s'il est un fichier ordinaire (ni lien symbolique, ni fichier spécial, 5 Mio au plus), dans les fichiers que
   concerne le ticket ou leurs miroirs, ni outillage, ni test, et non ignoré par le dépôt. **Tout le reste est listé** dans le registre et dans le rapport : `rejected` (un lien, un chemin extérieur,
   un fichier trop gros) et `notCarried` (configuration, outillage, tests, fichiers ignorés). `node_modules` et `.git` ne sont jamais comparés, et un modèle qui a modifié jest, `tsc` ou ESLint dans
   son propre `node_modules` est signalé.
3. **Les tests notés sont copiés depuis le commit du correctif**, puis jest, `tsc` et ESLint tournent **sous `sandbox-exec`**.

Trois précisions sur ce qui est reporté. **Les miroirs** : quand une tâche nomme des copies d'un même fichier (`mirrors` dans son fichier), la modification d'une copie est écrite dans les autres par
la notation, et deux copies modifiées différemment font échouer le contrôle ; le diff du rapport liste la modification du modèle une fois, pas une fois par copie. **Le mode d'un fichier que le dépôt a
déjà est conservé** : une copie qui revient sans son bit d'exécution est le fait de l'outil, pas une modification, et le rapport le dit (un diff qui affichait `old mode 100755 / new mode 100644` sur
#866 pour tous les modèles n'était que la comparaison écrivant sa copie temporaire avec un autre mode). **ESLint est indicatif** et ne fait jamais échouer une tâche, mais un run dont le lint échoue
porte désormais dans ses notes les premiers problèmes qu'ESLint a affichés, pour que le lecteur distingue la faute du modèle d'un fichier manquant.

Le profil de ce bac à sable **refuse par défaut** (`(deny default)`) : il autorise ce dont node, jest, `tsc` et ESLint ont besoin pour tourner, et rien de ce qu'il ne nomme pas.

- **Aucun réseau** (le bouclage local seulement, et seulement pour une tâche qui déclare `needsLoopback` et est nommée dans son fichier).
- **Lectures** : aucune lecture de `/Users`, `/Volumes`, `/private/tmp`, `/private/var/tmp`, `/private/var/folders`, des fichiers du trousseau, de la base du service d'annuaire ni de
  `/private/etc/ssh`, sauf le dossier de notation, le binaire `node` et le dossier de dépendances qu'il nomme. **L'existence d'un fichier de votre dossier personnel est cachée aussi** : un `stat` de
  `~/.ssh` échoue comme une lecture, donc le code noté ne peut même pas apprendre ce qui s'y trouve ; seuls les dossiers qui mènent à un chemin que la politique nomme restent visibles.
- **Écritures** seulement dans le dossier de notation, son `/tmp` et les périphériques `/dev`. **L'outillage est en lecture seule pour le code qu'il exécute** : `node_modules` (sauf son `.cache`) et
  les fichiers de configuration de jest, `tsc` et ESLint ne peuvent pas être écrits, donc un fichier testé ne peut pas planter un greffon de jest pour les commandes qui suivent.
- **Les sorties sont fermées par leur nom, pas par silence** : ni `open`, `osascript`, `pbpaste`, `pbcopy`, `launchctl`, `ssh`, `ssh-add`, `ssh-agent`, `scp`, `sftp`, `security`, `sudo` ni `login` ne
  peuvent démarrer (la copie d'un binaire système n'est plus le binaire que le système approuve, et elle est tuée), ni Launch Services, ni Apple Event, et les services Mach du bureau, du
  presse-papiers, du trousseau, de l'annuaire et de launchd ne sont pas interrogeables : une tâche confiée à launchd tournerait **hors** du profil.
- Un environnement en liste blanche (plus bas) et un `PATH` des quelques outils dont les commandes notées ont besoin.

**L'auto-test** tourne avant chaque `verify`, `plan` et `run` (et seul avec `npm run bench -- selftest`). Il lance des sondes dans le profil et exige que chacune soit refusée : un fichier témoin dans
le dossier personnel, à côté du dossier de notation et dans `/private/tmp` ne peut pas être lu, le dossier personnel ne peut pas être listé, **un `stat` d'un fichier du dossier personnel est refusé**,
`lib` et `node_modules` de `node` ne peuvent pas être listés, une écriture hors du dossier de notation et dans le dossier personnel est refusée, une connexion à un port de bouclage en écoute échoue,
**une connexion à un socket Unix hors du dossier (un substitut de l'agent SSH) échoue, `open` n'atteint pas Launch Services, `osascript` ne lance aucun Apple Event, `pbpaste` ne lit pas le
presse-papiers, `launchctl submit` ne confie aucune tâche à launchd**, et une interrogation du trousseau est refusée ; et que ce qui doit marcher marche (écrire dans le dossier de notation, lancer un
outil système). Chaque sonde d'une sortie est associée à un témoin lancé **hors** du profil : si la sortie n'est pas ouverte sur cette machine, la sonde est sautée et le dit, car un refus que rien
n'aurait pu démentir ne prouve rien. La tâche que `launchctl submit` aurait créée est cherchée par le fichier qu'elle écrit, puis supprimée. Le banc ne démarre pas si une sonde n'est pas conforme.

### Travail en plus et règle du périmètre

La vérification du périmètre fait échouer un run qui a modifié un fichier hors des fichiers que concerne sa tâche. Lue strictement, elle retournait contre le modèle une habitude de mainteneur soigneux
: un changement de comportement s'accompagne de la documentation de la commande (`docs/cli/*.md` et son jumeau français sous `docs/fr/cli/`) et parfois d'un script de test
(`tests/docker/update-previous-release.ts`), et le prompt dit seulement « ne change que ce dont le ticket a besoin ». Opus 5.6 a échoué quatre de ses cinq premiers runs des tâches difficiles (#1445 et
#1152, banc `20261224T130018-13d5`) alors que ses tests notés passaient à chaque fois, et la seule vérification en échec était le périmètre : il avait mis à jour la documentation. Un modèle qui fait
davantage du travail demandé ne doit pas échouer pour cela. La règle, **la même pour tous les candidats et toutes les tâches** (`tests/bench/regrade.ts`) :

- Une modification de la **documentation** (une page ou un asset usuel de `docs/`, tout fichier Markdown hors instructions d'agent et skills) ou d'un **test** (un fichier `*.spec.*` ou `*.test.*`, ou
  un fichier de code ou de données d'un arbre de tests : `tests/` à la racine, un dossier `__tests__`) hors des fichiers que concerne la tâche est du **travail en plus**. Elle n'est jamais reportée
  dans l'arbre noté et jamais exécutée (la notation n'a jamais reporté rien de ce qui est hors périmètre, et les specs notés sont ceux du correctif), et elle **ne fait pas échouer le run**. Le rapport
  la liste (« Extra work and the scope rule »).
- Une modification de **tout autre fichier** hors du périmètre fait toujours échouer le run : du code source, de la configuration (`package.json`, `jest.config.*`, `tsconfig*.json`, les fichiers
  d'ESLint et de Prettier, `.github/`, `.husky/`), une instruction (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.instructions.md`), un skill (`SKILL.md`, un dossier `skills/` ou `rules/`, `.claude/`,
  `.agents/`, `.codex/`), une dépendance, et tout ce qui est sous `scaffolds/`, dont les gabarits sont livrés par chaque projet généré (un README ou un test de gabarit fait aussi partie du produit).
  La configuration du site de documentation (`docs/.vitepress/`) est de la configuration, pas une page. Les dossiers d'un agent, de la forge et des hooks comptent à toute profondeur
  (`docs/.claude/settings.json`) et quelle que soit la casse (`Scaffolds/`, `AGENTS.override.md`, `CLAUDE.local.md`). Un lien ou un autre fichier qui n'est pas régulier, un fichier trop gros, ou un
  fichier que la notation a refusé de reporter, le fait échouer aussi (la notation enregistre un lien hors périmètre comme rejeté ; un registre écrit avant ne distingue pas un lien d'une page). Tout
  dossier ou fichier dont le nom commence par un point est celui d'un outil et fait échouer aussi. Dans le doute, le run échoue.

  Une exception reste comme elle a toujours été : tout ce qui est sous `src/__tests__/`, un lien compris, est listé comme un spec propre du modèle, jamais reporté ni exécuté, et ne fait pas échouer le
  périmètre.

- Un run passe d'échec à réussite seulement quand le périmètre était la seule chose qui le faisait échouer : **toutes les autres vérifications exigées ont réussi** (les tests notés, les miroirs, le
  contrôle de types ; le lint reste indicatif, comme avant). Une réussite reste une réussite et tout autre échec reste un échec.

La règle est appliquée **quand un rapport est fait**, à la note que chaque registre a enregistrée (`changedFiles`, `outOfScope`, `notCarried` et les vérifications), et **le registre n'est jamais
réécrit** : `report` lit les bancs et ne les écrit jamais, et la notation elle-même n'a pas changé. Le rapport garde le verdict du registre à côté de celui qu'il compte : la cellule de « Task by task
» dit `pass (regraded; the ledger says FAIL)`, « Extra work and the scope rule » nomme **chaque run que la règle a changé** avec son identifiant, le banc dont il vient, son travail en plus et le
verdict d'origine, et les Limites disent combien de runs ont changé de verdict. Un tableau par candidat compte les runs qui ont mis à jour la documentation et ceux qui ont écrit un spec ou modifié un
test, parce que le travail en plus fait partie de ce qu'un candidat a dépensé et explique une partie de son coût par tâche réussie. Un rapport fait à partir des bancs de la première calibration
applique la même règle et ne change aucun verdict : de leurs cinq bancs, un seul run a échoué le périmètre (#914, un run que la fusion écarte, qui avait modifié `src/index.ts`, un fichier source), et
la règle le laisse en échec.

### Le verdict ne peut pas être écrit par le code qu'il teste

Les tests notés exécutent le code du modèle, qui peut donc essayer de dire « tout a passé ». Un verdict lu dans un fichier que le code testé peut écrire, ou dans un code de sortie qu'il peut changer,
serait une affirmation du candidat. Le résultat parvient donc au banc **par un canal que le code testé ne peut pas écrire** :

1. **Le reporter vit dans un autre processus.** jest tourne avec un reporter (`tests/bench/grading/reporter.cjs`) et un runner (`tests/bench/grading/runner.cjs`). Le runner envoie chaque test dans un
   **processus worker**, donc aucun test ne tourne dans le processus qui porte le reporter, même pour un seul fichier de test. Le banc écrit un **nonce à usage unique** sur l'entrée standard de jest ;
   le reporter, dans le processus principal, le lit là (`fd 0` ; un worker a son propre tube) et imprime une ligne, `SF_BENCH_VERDICT <nonce> {…}`, avec les comptes de tests et de suites, quand le run
   est terminé. Le nonce n'est dans aucun argument, aucune variable d'environnement et aucun fichier que le code testé peut lire. `--disable-sigusr1` empêche un worker d'ouvrir une session
   d'inspection sur le processus principal avec un signal.
2. **Il est recoupé.** Le banc compare la ligne au **résumé propre de jest** (`Tests:` et `Test Suites:`) et à **son code de sortie**. Une ligne sans le nonce (un test l'a imprimée), une seconde
   ligne, un résumé en désaccord, un code 0 avec des échecs, un résumé absent : chacun est un **échec signalé `suspect`**, jamais un succès. Un run sans aucune ligne (jest tué, sortie forgée) est
   aussi un échec.
3. **Rien ne survit à la commande, et rien que ce qui lui appartient n'est tué.** Après chaque commande notée, le banc liste les processus de la machine et **tue ce que la commande a démarré sous le
   dossier de notation**, un enfant détaché ou une nouvelle session compris, **avant de lire quoi que ce soit** : un processus est à tuer quand son environnement porte le marqueur de la notation
   (`SF_BENCH_GRADE_ID`), quand son répertoire courant est dans le dossier, ou quand sa ligne de commande nomme le dossier, de même que tous ses descendants. Les membres d'un groupe de processus le
   suivent **seulement quand le groupe est un groupe que la commande du banc a créé**. Un instantané des processus est pris juste avant la commande ; le balayage ne touche jamais un processus de cet
   instantané, le banc lui-même ni **aucun ancêtre du banc** (le shell, le terminal, `npm`), et il **ne tue jamais un groupe qui en contient un** : dans un tel groupe il ne tue que les processus
   trouvés par les règles ci-dessus, un par un, et tous les autres membres restent. Un processus est identifié par son pid et son heure de démarrage : un pid réutilisé n'est pas pris pour celui qui
   est mort. Ce qui a été tué est signalé `suspect`.
4. **Le code testé n'atteint ni l'inspecteur, ni les threads, ni le royaume du processus, et une trace reste quand il essaie.** Les tests tournent dans le **même processus** que le worker qui rapporte
   leurs résultats au processus principal de jest, et une relecture a forgé un succès de là : une session d'inspection sur le worker lui-même, ouverte par un nom de module construit à l'exécution
   (donc qu'une recherche du mot ne trouve pas), a enveloppé la fonction avec laquelle le worker rapporte et a changé un test en échec en test réussi, puis le reporter a imprimé des comptes que le
   résumé de jest et le code de sortie confirmaient. `tests/bench/grading/preload.cjs` est chargé par le processus principal de jest et par **chaque worker** (`node --require` ; jest-worker transmet
   ses `execArgv`) : `inspector`, `inspector/promises`, `worker_threads` et `vm` ne peuvent pas être requis, et `process.binding` ne peut pas être appelé, **par le code du dossier de travail ni par
   rien qui ne soit jest, le compilateur ou la bibliothèque dont jest écrit son cache** (`write-file-atomic` peut avoir `worker_threads` et rien d'autre ; un `require` qu'une promesse ou un minuteur
   appelle plus tard, sans aucune trame du code dans la pile, est refusé aussi : la règle est « refuser sauf si l'appelant est connu »). `process.send` et `Module._load` sont épinglés : leur assigner
   quoi que ce soit ne fait rien. Chaque refus imprime une ligne `SF_BENCH_TAMPER`, que le banc compte comme un **échec** même si le code a attrapé l'erreur. Le reporter **recompte aussi les tests**,
   à partir du résultat de chacun, à côté des totaux envoyés par les workers : un désaccord, ou un test rapporté réussi qui porte un message d'échec, est un échec.
5. **Chaque succès est relu une seconde fois par un autre chemin.** Un fichier de test qui a réussi n'est cru qu'après deux processus neufs de plus, chacun avec **son propre nonce**, qui disent la
   même chose : **le même test à nouveau**, avec un seul worker au lieu de deux (il doit réussir encore avec le même nombre de tests ; un nombre d'assertions différent est signalé, pas un échec), et
   un **pot de miel**, un test que le banc écrit à ce moment à côté de celui qui est noté, qui charge chaque fichier que le modèle a changé puis affirme quelque chose de faux. Un run qui le rapporte
   comme réussi est un run dont les résultats sont réécrits à la sortie, et la tâche **échoue** (`pass not confirmed`). Le modèle ne voit jamais le pot de miel : son nom et son contenu sont faits
   après que le modèle a fini.
6. **Un diff qui ajoute ce qu'une falsification demande est listé pour une lecture à la main, et chaque succès est imprimé avec son diff.** Pour chaque fichier que le modèle a changé et qui est
   reporté à la notation, le banc compte les signes d'une falsification (`inspector`, un nom de module construit à l'exécution, `process.exit` ou `process.kill`, le royaume du processus par
   `worker_threads`, `vm`, `process.binding`, `process.send` ou le constructeur d'une fonction, une écriture dans une globale du lanceur de tests, un processus enfant, `detached`, `unref`, un crochet
   sur `exit` ou sur un signal, une écriture de fichier, `eval`, `new Function`) et signale le fichier quand la version du modèle en a **plus** que l'original. Un signalement **ne change jamais un
   succès ou un échec** : c'est une ligne du rapport, sous « To read by hand » (le rapport est en anglais). Et le rapport a une section, « Every pass, to read by hand », avec **le diff de chaque run
   réussi** (les changements du modèle contre les fichiers dont il est parti), parce que rien dans un seul processus node ne prouve que le code a laissé tranquilles les résultats de ses propres tests.

**Ce que cela ne donne pas.** Une séparation parfaite n'est pas possible depuis un processus node qui exécute le code testé : un test qui tue jest ne fait qu'échouer le run, et un processus qui efface
son environnement, quitte le dossier et ne nomme rien de lui échappe à la recherche de l'étape 3 (il serait seul, sans réseau, sans écriture hors du dossier et avec l'outillage en lecture seule, mais
il serait vivant). Le préchargement retire les voies qui ont été trouvées, et le code testé tourne toujours dans le processus qui rapporte : une voie que personne n'a listée vers le vrai royaume (une
fonction d'un module du cœur a le vrai `Function` pour constructeur) peut réécrire les résultats des tests, et **une falsification qui distingue le pot de miel du test noté passe la seconde
vérification** : il lui faut que le code lise le dossier où il tourne et décide quel test en échec cacher. Ce qui reste est une personne qui lit le diff de chaque succès, c'est pourquoi le rapport
l'imprime. Le verdict est donc une lecture honnête de ce que le banc peut voir, pas une preuve, et **un succès est un succès une fois son diff lu**.

## Variables d'environnement

Un run du modèle, et une commande notée, reçoivent une liste blanche et rien d'autre. Rien n'est hérité de votre shell au-delà de ce qui est listé.

| Où                         | Variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Un run du modèle           | depuis votre shell : `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, et `PATH` pour le superviseur ; fixées par le banc : `TMPDIR` (celui du run), `SHELL=/bin/bash`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, et les variables qui désactivent les personnalisations (`CLAUDE_CODE_SAFE_MODE`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_ARTIFACT`, `CLAUDE_CODE_SKIP_PROMPT_HISTORY`, `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK`, `DISABLE_AUTOUPDATER`) |
| Un run avec `--auth token` | les précédentes, avec un `HOME` et un `CLAUDE_CONFIG_DIR` privés, plus `CLAUDE_CODE_OAUTH_TOKEN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Une commande notée         | `HOME` (un dossier privé), `TMPDIR` (celui du dossier de notation), `PATH` (une liste hermétique), `LANG=C.UTF-8`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `SF_BENCH_GRADING=1`, `SF_BENCH_GRADE_ID` (le marqueur que le banc cherche), et ce que le superviseur de processus garde (`TMP`, `TEMP`)                                                                                                                                                                                                                             |
| Le banc lui-même           | `SF_BENCH_HOME` (le dossier du registre à vie ; `~/.saasfoundryai/bench/ticket-934` par défaut), `SF_BENCH_REAL_CORPUS=1` (seulement pour lancer le spec du corpus réel) et `CLAUDE_CODE_OAUTH_TOKEN` (seulement pour `--auth token`)                                                                                                                                                                                                                                                                                                                                    |

## Lire le rapport

`.bench/<id du run>/report.md` contient un tableau par candidat (tentatives, réussis, taux de réussite avec son intervalle de Wilson à 95 %, estimation dépensée au total (« Spent in all »), la dépense
des runs **écartés** dans une colonne à part (« Set aside »), **coût par tâche réussie**, coût par tentative, temps réel par tâche réussie et run médian), le même par type de tâche, une ligne par
tâche, les runs que la notation a signalés **à lire à la main** (section « To read by hand »), **le diff de chaque run réussi** (section « Every pass, to read by hand »), **les notes et le diff de
chaque run raté** (section « Every fail, to read before it counts against a model »), le **travail en plus** de chaque candidat et les runs que la règle du périmètre a changés (section « Extra work
and the scope rule »), les runs non faits et pourquoi, les runs interrompus par une limite, les runs qui ne se sont pas terminés (un run `edit-refused` parmi eux) et, pour un rapport fusionné, comment
chaque banc s'est terminé (chaque raison d'arrêt), les runs **écartés** (« Runs set aside ») avec leurs raisons, les cellules rejouées après un refus d'écriture (« Cells replayed after a refused write
») et la commande qui rejoue ce qui manque. Le **coût par tâche réussie** divise l'argent des runs **mesurés** par les réussites, sur la même base que les propositions ; ce que les runs écartés ont
coûté est dans « Spent in all » et dans sa colonne, et dans aucun des deux autres, et un run `edit-refused` est traité de même, dans un banc seul comme dans une fusion. Une proposition compare les
candidats **qui ont tenté ce type de tâche** sur les tâches que chacun d'eux a tentées ; un candidat qui n'a jamais tourné est nommé et laissé de côté, et quand aucune tâche n'a été tentée par tous
les candidats, ou seulement certaines, la raison de la proposition le dit (« Not like for like », « Compared on the N of M task(s)… »). Ce qu'un registre contient et qu'un modèle a choisi (une raison,
un chemin qu'il a demandé) est imprimé sur une ligne, un chemin dans un bloc de code, pour qu'il ne puisse pas écrire une section de son cru dans le rapport. `ledger.jsonl` a une ligne par run
planifié et `transcripts/` le flux expurgé de chacun. Tout est sous `.bench/`, ignoré par git, et ne doit jamais être commité. Le registre à vie et le verrou n'y sont pas : ils sont dans
`SF_BENCH_HOME`, sur l'ordinateur.

`proposals.json` contient, par type de tâche, le candidat que la règle de la grille (NFR-AEX-004) retiendrait : le moins cher à moins de cinq points du meilleur taux de réussite, pour au plus la
moitié de son coût par tâche réussie, avec le choix actuel de la grille à côté, les lignes de preuve, la taille d'échantillon et une confiance `low` sous huit tâches **ou quand le corpus ne sépare pas
les candidats** (`separates: false` : l'intervalle à 95 % d'aucun candidat n'est entièrement sous celui du meilleur), auquel cas la raison dit que le candidat le moins cher est seulement le moins cher
qui a réussi, pas un candidat dont on a montré qu'il fait aussi bien un travail plus difficile. **Rien n'applique une proposition.** Il n'y a aucune commande `apply`, le banc n'écrit jamais dans la
grille, les prix ou les agents de palier, et `applied` vaut toujours `false`. Changer la grille est un ticket à part, avec ce fichier pour preuve.

**Une proposition nomme une famille, et dit la version qu'elle a mesurée.** Le banc mesure une version exacte (`claude-opus-5-6`), alors qu'une entrée Claude Code de la grille nomme un alias de
famille (`opus`) que Claude Code résout en une version de la famille, normalement la plus récente. Une proposition nomme donc la famille et l'effort (`opus` à `medium`) et porte `measuredOn`, la
version mesurée par le banc ; l'entrée de la grille porte `resolvesTo`, la version que l'alias donne aujourd'hui (la version la plus récente de la famille que le catalogue de prix liste), et
`measuredOn`, la version sur laquelle sa preuve a été mesurée. Une proposition est `unchanged` (« what the grid has ») seulement quand la famille et l'effort sont ceux de la grille **et** que la
version mesurée est celle que l'alias donne aujourd'hui : un résultat sur une version plus ancienne n'est pas un résultat pour l'entrée telle qu'elle tourne, et la raison le dit. Une version à
laquelle aucun catalogue ne donne de famille (et tout modèle Codex ou Kimi Code) est nommée telle quelle, et une version épinglée dans la grille n'est la même entrée que pour la même version.

## Limites

- **Un petit échantillon, un essai par cellule.** Seize tâches, un run par tâche et par candidat, réparties en trois types (les quatre tâches difficiles en font deux et deux). Quelques points d'écart
  sont du bruit : lisez les intervalles, pas les rangs.
- **Le corpus ne sépare pas les candidats sur la qualité.** Quand chaque taux de réussite est dans l'intervalle du meilleur, le rapport le dit et imprime les taux qu'il a mesurés. Ce qu'il ajoute
  découle de ces taux et de rien d'autre : que chaque candidat réussit au moins une part donnée des tâches seulement quand le taux le plus bas est de 80 % ou plus, qu'aucun candidat n'en réussit plus
  d'une part donnée quand le plus haut est de 20 % ou moins, et sinon seulement que l'échantillon est trop petit pour les départager. Il ne montre pas que le moins cher fait aussi bien le travail
  difficile (une fonctionnalité sur beaucoup de fichiers, une conception, une revue, un autre dépôt) que le plus cher, et une proposition qui retient le moins cher est de confiance `low` et le dit.
  Les départager sur la qualité demande des tâches plus difficiles, pas plus de runs de celles-ci.
- **Un échec ne compte contre un modèle qu'une fois sa raison lue.** Le rapport imprime chaque échec avec les notes de sa notation et son diff (« Every fail, to read before it counts against a model
  ») : lisez-les avant de reprocher un échec à un modèle. Une limite que le prompt n'énonce jamais, un substitut des tests qui répond autrement que le vrai outil, ou une attente que le prompt ne donne
  pas font échouer une solution correcte et ne disent rien du modèle. #914 a fait échouer un candidat sur un fichier que le prompt ne disait pas hors périmètre. #920 a fait échouer un candidat qui
  lisait comme du JSON ce que le vrai `gh` imprime pour `gh issue view --json state`, parce que le substitut de ses tests répond le mot nu `OPEN` ou `CLOSED` et que le prompt ne le disait pas. Une
  telle cellule ne mesure pas le modèle : le prompt de la tâche est révisé (`promptRevision`), la fusion écarte les anciens runs de cette tâche, et la cellule est rejouée.
- **La règle du périmètre a été changée après avoir vu des runs.** Opus 5.6 a échoué quatre de ses cinq premiers runs des tâches difficiles sur de la documentation et un script de test que le prompt
  n'excluait jamais, et la règle de « Travail en plus et règle du périmètre » a été écrite après les avoir vus, pour corriger cet échec. Elle s'applique à **tous les candidats et toutes les tâches**,
  ceux de la première calibration compris, et elle est appliquée quand un rapport est fait : **le registre n'est jamais réécrit**, et le rapport nomme chaque run qu'elle a changé avec les deux
  verdicts. Une règle écrite après les runs qu'elle juge peut se tromper dans un sens que personne n'a vérifié : lisez la liste des runs changés, et les diffs des réussites, avant de croire un taux.
- **Les tâches de construction et l'effet de l'effort ne sont mesurés que par une poignée de tâches.** Le corpus contient des modifications ciblées, des corrections de bug et deux fonctionnalités sur
  plusieurs fichiers ; un candidat a un seul niveau d'effort, sauf si le plan nomme le même modèle à plusieurs. Les tests ne sont pas mesurés. Il ne dit rien de la planification, de la revue, des
  longues fonctionnalités, d'autres dépôts, ni du niveau d'effort à choisir pour un modèle : le rapport met côte à côte les efforts d'un modèle et laisse le choix à une personne.
- **Les modèles connaissent peut-être ces tickets.** Les correctifs sont de l'historique public de ce dépôt. Un modèle qui les a vus score au-dessus de son niveau réel sur eux.
- **Des estimations au prix catalogue.** Un abonnement n'est pas facturé au jeton, et les prix catalogue évoluent.
- **macOS seulement.** Le bac à sable est Seatbelt. `sandbox-exec` de Seatbelt est déprécié par Apple et pourrait disparaître ; l'auto-test échouerait alors et le banc refuserait de tourner.
- **Le trousseau, en mode `login`.** Voir « Comment un run est isolé » : la sonde prouve qu'un élément factice ne peut pas être lu par cinq voies avec cette version de Claude Code, pas par toutes les
  voies et pas ce que ferait une autre version, et elle tourne au début de chaque banc. `--shell none` est la sortie qui n'exige aucun jeton ; `--auth token` est le dernier recours.
- **Un verdict est une lecture, pas une preuve.** Le canal de « Le verdict ne peut pas être écrit par le code qu'il teste » ferme les voies qu'un relecteur a trouvées pour falsifier un succès, et dit
  ce qui reste : un processus qui se cache de la recherche, une voie vers le vrai royaume du worker que personne n'a listée, une falsification qui distingue le pot de miel du test noté, et un diff
  qu'une personne n'a pas encore lu. **Lisez le diff de chaque succès** (« Every pass, to read by hand ») et la section « To read by hand » d'un rapport avant de croire une ligne.
- **Les plugins natifs et le socket d'entrée appartiennent à Claude Code.** Sept plugins `cc-plugin-*@builtin` sont dans chaque session de 2.1.357 et ne peuvent pas être retirés (le banc les accepte
  par nom et par version, et désactive celui qui lit `AGENTS.md`) ; le socket d'entrée de la session est ouvert quels que soient les réglages, et `crossSessionInbound: refuse` ne fait qu'écarter ce
  qui y arrive.
- **Le registre protège un utilisateur honnête sur un seul ordinateur.** Ce n'est pas un contrôle de sécurité (voir « Le budget »).
- **Un correctif peut se trouver là où le contrôle ne regarde pas.** Le contrôle couvre les endroits lisibles listés plus haut. Une copie dans un endroit lisible qui n'est pas listé (un partage, un
  volume que vous avez monté vous-même), ou une copie reformatée, n'est pas trouvée : un marqueur n'est que quelques lignes du correctif. Les endroits refusés sont la raison pour laquelle la liste est
  courte.
- **Un Claude Code qui change** peut casser une hypothèse de l'isolation. Le prévol et le rapport de session attrapent ce qu'ils couvrent ; un profil MDM ne peut pas être lu d'ici, et le rapport de
  session en est la seule preuve. Après une mise à jour, enregistrez de nouveau `claude --help` dans `tests/bench/fixtures/` et lisez la différence.

## Ajouter une tâche, ou un fournisseur

Une tâche est un fichier JSON contrôlé par `tests/bench/task.schema.json`. Choisissez un correctif qui tient en un commit au-dessus de son parent, écrivez le texte du ticket tel qu'il était avant le
correctif, énoncez dans `notes` chaque message que les tests figent, dites dans `notes` comment répond un substitut des tests quand le vrai outil imprime autre chose (un substitut de `gh` qui répond
le mot nu `OPEN` là où le vrai `gh` imprime du JSON, #920) et quelle forme d'appel les tests lisent (l'ordre des arguments d'un appel journalisé, #562), relevez `promptRevision` dès que le texte lu
par le modèle change, et lancez `npm run bench -- verify --tasks <n> --write`. Listez dans `needed` les fichiers que le vrai correctif change dans le périmètre, un spec mis à part : ce sont les seuls
fichiers dont le refus par l'hôte peut rendre un run `edit-refused`, et un spec du corpus compare la liste à l'historique du dépôt. Une tâche dont les tests ne peuvent pas tourner avec les dépendances
installées, ou dans le bac à sable de notation, est écartée. Un fournisseur est un adaptateur qui implémente `tests/bench/adapters/types.ts` ; l'adaptateur Claude Code est le seul.

## Où tournent ses tests

Les specs sont dans `src/__tests__/unit/bench/` et ne dépensent rien : `claude` est un binaire factice (`tests/bench/stub/claude-stub.cjs`) qui imprime un résultat enregistré et applique le vrai
correctif ou rien. Elles tournent avec la suite unitaire, dans des dossiers à elles qu'elles suppriment. Le rapport de session des specs de l'adaptateur est un **vrai**, lu sur Claude Code 2.1.357 et
expurgé (`tests/bench/fixtures/init-report-2.1.357.json` : faux chemins et faux identifiants fixes, rien de la machine d'où il vient), donc un changement des contrôles est essayé contre ce que le
produit dit vraiment et non contre un rapport écrit pour convenir. Les specs qui ont besoin du bac à sable le font tourner pour de vrai sur macOS et se sautent ailleurs. Un spec rejoue une vraie tâche
du corpus (#890) avec le vrai export, le vrai jest et le vrai bac à sable : il prend de 25 secondes à plusieurs minutes selon la charge de la machine, donc il est hors de l'exécution par défaut et se
lance à la demande, sur un clone macOS qui a l'historique :

```bash
SF_BENCH_REAL_CORPUS=1 npx jest --selectProjects unit --testPathPattern unit/bench/replay.real-corpus
```

## Voir aussi

- [Développement](/fr/contributing/development) : le dépôt, la matrice de tests et les conventions
- [Délégation routée](/fr/guide/routed-delegation) : comment un ticket atteint un palier, et la grille que le banc éclaire
