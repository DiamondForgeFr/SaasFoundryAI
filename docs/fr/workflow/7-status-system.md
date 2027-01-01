# Workflow complet à 7 statuts

Le preset **SaaSFoundry** fait passer chaque ticket de livraison par sept statuts. Chaque statut impose des étapes et des conditions de sortie. L'agent lit la description correspondante dans
`.claude/skills/sf-workflow/statuses/` avant d'agir.

::: tip Deux workflows natifs

Cette page décrit le preset d'équipe complet. Le preset **SaaSFoundry Solo** utilise cinq statuts (`Backlog → In progress → AI testing → In review → Done`) : il retire `Ready` et la phase séparée
`Human testing`. Des workflows personnalisés peuvent aussi être créés avec `sf workflow create`.

:::

## Vue d'ensemble

| #   | Statut            | Rôle                                                                   |
| --- | ----------------- | ---------------------------------------------------------------------- |
| 1   | **Backlog**       | Cadrage : complexité, analyse, plan et validation                      |
| 2   | **Ready**         | File de tickets validés et prêts à être pris                           |
| 3   | **In progress**   | Implémentation active, sous-tickets et commits                         |
| 4   | **AI testing**    | Validations automatisées et exécution du plan de test                  |
| 5   | **Human testing** | **Validation fonctionnelle** de la fonctionnalité sur une PR brouillon |
| 6   | **In review**     | **Revue de code** sur une PR prête, avec CI complète                   |
| 7   | **Done**          | Fusion vérifiée et nettoyage                                           |

Un `sf-epic` agrège des livraisons : il ne possède ni branche ni pull request. Il reste `In progress` pendant la livraison de ses enfants et n'atteint `Done` que lorsque tous ses enfants natifs sont
eux-mêmes `Done`.

Un spike (`sf-spike`) est une idée à explorer : ni branche ni pull request. Il reste `In progress` jusqu'à la décision du développeur (voir
[Les spikes](/fr/workflow/github-integration#les-spikes-le-type-sf-spike)).

## 1. Backlog

**Entrée :** une idée, une demande de fonctionnalité ou un défaut est créé.

**Actions obligatoires :**

1. Lire complètement le ticket.
2. Détecter la complexité 🐛 / 🟢 / 🟡 / 🔴 ; le développeur tranche.
3. Analyser avec une profondeur adaptée au niveau.
4. Produire un plan adapté. Les plans medium et complex exigent une approbation explicite.
5. Challenger les spécifications, les cas limites et l'approche technique.
6. Vérifier problème, critères d'acceptation, contexte technique et label de complexité.

**Sortie :** complexité définie, analyse et plan requis terminés, spécifications validées. Aucune branche ni implémentation ne commence ici.

## 2. Ready

**Entrée :** le ticket est validé et priorisé.

L'agent attend que le développeur lui attribue explicitement le ticket. `Ready` est une file d'attente, pas une phase de travail. Ce statut n'existe pas dans le preset Solo.

## 3. In progress

**Actions obligatoires :**

1. Lire `.saasfoundry.json`, notamment la branche de travail et la convention de nommage.
2. Créer la branche de fonctionnalité depuis la branche configurée.
3. Déplacer le ticket vers `In progress` avec le CLI du workflow.
4. Décomposer si nécessaire en sous-issues GitHub natives, jamais en simples cases Markdown.
5. Implémenter par incréments. Un enfant normal possède sa branche et sa PR ; un enfant `nature:bundled-pr` devient un commit atomique sur la branche du parent.
6. Fermer chaque enfant dès que sa livraison est vérifiée.
7. Committer et pousser avant de demander `AI testing`.

Qui construit le ticket dépend de la délégation enregistrée du projet, que la ligne `delegation:` de `sf status` indique (la réponse partagée est le défaut de l'équipe, et un clone peut y déroger).
Lorsque le développeur l'a permis, la session conversationnelle reste son interlocutrice et confie le ticket, de In progress à la fin d'AI testing, à un agent en arrière-plan dans son propre worktree.
Un changement trivial (un seul fichier connu, environ 20 lignes au plus) reste dans la session. Sinon la session construit elle-même le ticket, un à la fois, et le dit. L'agent délégué crée sa propre
branche dans son worktree et n'enregistre jamais l'accord : seule la réponse du développeur lui-même le fait.

**Sortie :** implémentation poussée, commits distants et code prêt à valider.

## 4. AI testing

**Actions obligatoires :**

1. Publier le plan de test : prérequis, scénarios, résultats attendus et non-régression.
2. Exécuter build, lint, vérification des types, tests unitaires et la voie de validation prévue par le dépôt. Les suites complètes ne tournent qu'une fois, ici, à la fin d'AI testing, et non après
   chaque itération : pendant le travail, l'agent exécute les tests que son changement touche ; après un rebase, il relance ces tests, pas tout.
3. Exécuter manuellement chaque scénario du plan et documenter le résultat.
4. En cas de défaut : corriger, committer, pousser et recommencer la validation par les tests que le changement touche ; les suites complètes ne se relancent que si la correction touche du code
   partagé.

Un agent délégué s'arrête au rapport vert, avec le ticket toujours en AI testing et la pull request toujours en brouillon. Il ne fusionne jamais. La session reprend la main : elle mène la revue
contradictoire d'un ticket complexe, puis effectue la transition que le parcours prévoit.

**Sortie :** contrôles verts, scénarios validés et aucun blocage ouvert.

## 5. Human testing — validation fonctionnelle

Cette phase est une **recette de la fonctionnalité**, pas une revue de code. Le workflow ouvre une pull request en **brouillon** afin que le développeur puisse inspecter et tester un état distant
stable.

1. Le développeur teste les parcours et confirme que la fonctionnalité répond au besoin.
2. Si un défaut est trouvé, l'agent explique la correction, l'implémente, pousse puis retourne en `AI testing`.
3. Après validation, les tests de non-régression nécessaires sont ajoutés et vérifiés.
4. Le développeur rend alors la PR prête (**Ready for review**) : sur ce parcours, sortir du brouillon lui revient, jamais à l'agent.

Un ticket marqué `ui` n'entre en `Human testing` qu'avec l'enregistrement de sa maquette validée (ou des visuels fournis par le développeur) : voir
[le garde-fou de maquette UI](/fr/guide/workflow-system#le-garde-fou-de-maquette-ui).

Le développeur s'adresse à la session, qui reste son interlocutrice. Lorsque la délégation est permise, la session ne code pas la correction : un défaut, ou le travail d'IA que la validation laisse
(tests de non-régression, suites), retourne à l'agent propre au ticket, dans le même worktree, qui remet le ticket en `AI testing`.

Les tickets `nature:internal` peuvent ne pas exiger cette phase selon les règles configurées. Le preset Solo n'a pas de statut `Human testing` distinct : sa validation humaine a lieu pendant
`In review`. Sans `Human testing`, l'agent ouvre la PR en brouillon pendant `AI testing` et la rend prête lui-même avec `ready-pr` à la fin d'`AI testing` ; pour un ticket délégué, c'est la session
qui le fait.

## 6. In review — revue de code

Cette phase est la **revue du code et de la qualité d'intégration**. La pull request quitte le mode brouillon et devient prête à relire.

1. Vérifier que la PR lie le ticket, résume le plan de test et les tests ajoutés.
2. Demander les reviewers requis.
3. Surveiller la CI complète et corriger toute régression.
4. Répondre aux commentaires de revue, modifier le code et compléter les tests si nécessaire.
5. Attendre les approbations et une CI verte.

Lorsque la délégation est permise, un défaut trouvé en revue, une CI rouge ou une modification demandée retournent à l'agent propre au ticket, dans le même worktree, comme un défaut trouvé en Human
testing. La session répond au relecteur et ne code pas la correction.

**Sortie :** revue approuvée et CI entièrement verte.

## 7. Done

**Entrée :** la pull request est fusionnée par le développeur, ou un enfant `nature:bundled-pr` a été validé dans la livraison de son parent.

1. Vérifier la fusion et que tous les enfants natifs sont `Done`.
2. Déplacer le ticket vers `Done` avec le CLI.
3. Synchroniser la branche de travail configurée et nettoyer uniquement les branches locales fusionnées qui ne sont plus utilisées.

## Parcours contrôlés par la nature du ticket

Tous les tickets ne représentent pas une livraison visible par l'utilisateur :

| Nature               | Parcours contrôlé                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `nature:user-facing` | Parcours Team complet avec test fonctionnel puis revue de code                                                                          |
| `nature:internal`    | Peut éviter la validation fonctionnelle séparée ; la politique de revue et la preuve de fusion restent obligatoires                     |
| `nature:bundled-pr`  | L'enfant atteint Done après validation de son commit atomique sur la branche du parent ; il ne possède aucune pull request individuelle |
| Epic                 | Son statut découle des enfants natifs ; il ne possède ni branche ni pull request                                                        |
| Spike                | Jamais en AI testing, Human testing ou In review ; il ne quitte `In progress` que par sa décision                                       |

Ces parcours sont encodés dans les garde-fous du workflow. Ils n'autorisent pas à inventer des raccourcis.

## La rédaction SRS suit un cycle distinct

Les tickets portant `srs:drafting`, `srs:update` ou `srs:new` restent dans la colonne `In progress` du board pendant le cycle suivant :

```text
AI draft → Human review → Spawning → Done
```

Utilisez `workflow-cli.sh transition-drafting` : les transitions du parcours de code vers AI testing, Human testing ou In review sont refusées.

## Pourquoi ces portes comptent

- `Backlog → Ready` bloque les spécifications ambiguës.
- `AI testing` évite de déléguer à une personne les défauts détectables automatiquement.
- `Human testing` prouve la valeur fonctionnelle avant la revue de code.
- `In review` contrôle la qualité du code, la CI et le regard d'un pair.
- `Done` exige une fusion réelle et des enfants terminés.

Le preset Solo réduit le nombre de colonnes, pas l'exigence de validation : sa PR en revue concentre le contrôle humain. Consultez les [règles des agents](/fr/workflow/ai-rules).
