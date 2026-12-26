# Règles des agents

Le workflow n'a de valeur que si l'agent respecte ses garde-fous. Ces règles sont contractuelles : une violation est un défaut de comportement, pas une préférence de style.

## 1. Lire le statut configuré avant d'agir

Avant une transition, une branche, une validation ou une pull request, l'agent lit `.saasfoundry.json`, demande le statut réel au CLI et consulte la description installée sous
`.claude/skills/sf-workflow/statuses/`. Le fichier d'entrée du skill reste court et renvoie aux fichiers qu'un agent n'ouvre que lorsqu'un cas l'exige (`reference/delegation.md`,
`reference/ui-gate.md`, `reference/pull-requests.md`, `escape-hatches.md`).

Il ne doit pas supposer le preset : le workflow d'équipe a sept statuts et Solo en a cinq, chacun avec ses documents et garde-fous. Un modèle personnalisé peut enregistrer d'autres statuts, mais
l'équipe doit fournir les documents et contrôles correspondants avant que l'agent puisse les suivre en sécurité.

## 2. Ne jamais sauter un statut du workflow actif

Les transitions suivent l'ordre déclaré dans `workflow.statuses`. Dans le preset complet :

```text
Backlog → Ready → In progress → AI testing → Human testing → In review → Done
```

Dans le preset Solo :

```text
Backlog → In progress → AI testing → In review → Done
```

L'absence de `Human testing` dans Solo est un choix du preset, pas un contournement : la revue de PR constitue son point de contrôle humain. À l'inverse, lorsqu'un statut est configuré, l'agent ne le
saute pas.

## 3. Ne jamais contourner le CLI du workflow

Les transitions, sous-tickets et mises à jour du tableau passent par `workflow-cli.sh` puis par l'adaptateur configuré. Aucun appel brut ne doit court-circuiter les contrôles.

Si une opération manque, il faut étendre l'interface plutôt que muter le tableau à côté d'elle.

## 4. Committer et pousser avant AI testing

Le code validé doit exister sur le dépôt distant. Sans cela, les tests ne sont pas reproductibles, la CI et le développeur n'inspectent pas le même état, et le plan de test ne prouve rien.

## 5. Utiliser de vrais sous-tickets natifs

La décomposition utilise des sous-issues natives, pas des cases Markdown. Un enfant normal a sa branche et sa pull request ; un enfant `nature:bundled-pr` apporte un commit atomique à la branche de
livraison du parent et ne possède aucune pull request individuelle.

## 6. Fermer chaque enfant à sa livraison

Un enfant est fermé dès que sa livraison est vérifiée : fusion pour un enfant normal, commit validé dans la livraison du parent pour un enfant groupé. Reporter toutes les fermetures à la fin
désynchronise le code et le tableau.

## 7. Bloquer Done tant que les enfants ne sont pas terminés

Avant `Done`, l'agent vérifie chaque ticket enfant natif :

```bash
.claude/skills/sf-tool-<outil>/<outil>-cli.sh list-incomplete-children <N>   # github-projects ou jira
```

Tout enfant dont le statut de tableau n'est pas exactement `Done` bloque la fin du parent.

Les enfants incomplets ne bloquent pas les phases AI testing, Human testing ou In review du parent. Le contrôle devient bloquant uniquement lors du passage du parent à Done.

## 8. Un agent par ticket, jamais de bascule en cours de livraison

Un ticket en implémentation, test ou revue reste avec son unique agent jusqu'à Done, retours de Human testing compris. Plusieurs tickets peuvent être en cours en même temps lorsque chacun a son agent
et son worktree (délégation `allowed`, voir [`sf agents delegation`](../cli/sf-agents.md#livraison-deleguee-des-tickets-sf-agents-delegation)) ; la session elle-même n'abandonne jamais la livraison
d'un ticket pour en livrer un autre. Si la délégation est refusée ou indisponible, le ticket actif est mené jusqu'à Done avant d'en prendre un autre. Seule une demande explicite du développeur
autorise une pause. Cette règle évite de mélanger branches, plans de test et sous-tickets.

## 9. Distinguer les deux validations humaines

Dans le workflow complet :

- **Human testing** = recette fonctionnelle de la fonctionnalité, sur PR brouillon ;
- **In review** = revue de code, sur PR prête avec CI complète.

Dans le workflow Solo, **In review** rassemble la revue de PR et le contrôle humain manuel nécessaire. L'agent doit présenter clairement ce que la personne valide à chaque étape.

## Pourquoi ces règles sont contractuelles

SaaSFoundryAI dogfoode les mêmes règles que ses utilisateurs. Les raccourcis pris dans ce dépôt seraient reproduits dans tous les projets générés. En cas de violation, la bonne réponse est de revenir
au dernier état cohérent et de reprendre la phase, pas de masquer l'écart.
