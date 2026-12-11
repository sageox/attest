# Writing scenarios worth keeping

Read this before you draft or review scenarios, and above all before you write the
first suite for a project that has none.

## You are writing the first suite: that is the point

Most products have never run their core journeys end to end. You can read the product
and write that first suite yourself, so the team starts with tests, not a blank folder.

Done badly, it is noise. Inferring scenarios from the code produces hundreds of tests
that restate the implementation. Teams keep a handful and delete the rest. Write a few
real ones instead.

## 1. Start from what customers come to do

Read these, in this order. Code comes last, and only to find where things are.

| Source | What it tells you |
|---|---|
| Docs, README, onboarding copy | What the product promises |
| The screens and routes | What a person can actually reach |
| Issues and support threads | What broke, and what broke twice |
| Release notes | What the team is proud of |
| The person you are working with | Which journey, if it broke, would lose a customer |

For each surface, name **2 to 6 intents**: what someone comes to do there, in their
words. "Send an invoice", not "POST /invoices".

## 2. Few, ranked, capped

- **Critical:** 5 to 10 journeys that would lose a customer if they broke. Tag them
  `@critical`.
- **Breadth:** the rest of the intents, at most about 6 per area.
- **Rank** by how often it broke × how loudly it is promised × how much it is used.
- **Stop** when the next scenario would restate one you have. Use a Scenario Outline
  for more examples of the same rule.

A first suite of 30 to 60 small scenarios beats 200 large ones.

## 3. One action per scenario

Each scenario proves one thing a person does: one `When`. Two `When`s, or an `And`
that is really a second action, means two scenarios sharing a body. Split them.

Small scenarios fail precisely. A red step names the broken journey; nothing after it
hides behind the failure.

## 4. Seed the setup; don't click through it

`Given` steps put the world in place. Run them through a business action's fast path
(an API call or a fixture; see [compile.md](compile.md), Given → fast), not through
the screens. Only the `When` drives the interface.

Sign-up gets its own scenario. It does not run again at the top of every other one.

## 5. Assert what changed for the customer

Each `Then` names something now true for the person or their data: the invoice is
marked Paid, the teammate can sign in, the export lists the payment. "The page shows a
table" passes when the feature is broken.

Apply this test to every `Then`: if it passes, what is now true for the customer? If
the answer is "a screen rendered", rewrite it.

## 6. Prove it can fail

Before trusting a green scenario, temporarily break the behavior it covers (turn the
feature off, return the wrong total) and run it. If it stays green, its `Then` asserts
the wrong thing. Fix the assertion, not the product. Then undo the deliberate break and
rerun the scenario green before moving on.

## 7. Catalog first, then green one at a time

1. Write the whole catalog as `.feature` files, one per surface, every scenario tagged
   `@wip`. The scaffolded `compiler.excludedTags` keeps `@wip` out of the compile, so
   an unwired catalog never fails a run.
2. Show the person the list: critical first, then breadth by area.
3. Remove `@wip` from one scenario, wire its steps, make it pass, prove it can
   fail. Then the next.

A `@wip` scenario is not coverage. It is the plan.

## Worked example: splitting a giant scenario

Before: one scenario, four actions, every step through the screens.

```gherkin
Scenario: Freelancer workflow
  Given Avery signs up with a new email
  And Avery adds a client "Jordan"
  When Avery creates a $1,200 invoice
  And Avery sends it to Jordan
  And Jordan pays it by card
  Then Avery sees the invoice marked Paid
  When Avery exports this month to accounting
  Then the export lists the payment
```

It re-tests sign-up on every run. A red at "Jordan pays" hides whether export works.
It takes minutes, mostly in setup.

After: three rules, one action each, setup seeded.

```gherkin
Rule: A sent invoice reaches the client
  Scenario: Avery sends Jordan an invoice
    Given Avery has a client "Jordan"
    When Avery sends Jordan a $1,200 invoice
    Then Jordan receives an invoice for $1,200

Rule: A paid invoice is marked Paid
  Scenario: Jordan pays a sent invoice
    Given Avery has sent Jordan a $1,200 invoice
    When Jordan pays it by card
    Then Avery sees the invoice marked Paid

Rule: Exports include payments
  Scenario: This month's export lists a payment
    Given Jordan has paid Avery's $1,200 invoice
    When Avery exports this month to accounting
    Then the export lists a $1,200 payment from Jordan
```

Sign-up lives in its own feature. Each `Given` takes seconds. A failure names one
journey.

## Checklist before you hand the suite back

- [ ] Every scenario traces to a customer intent you can name.
- [ ] Critical journeys are tagged and come first.
- [ ] One `When` per scenario.
- [ ] `Given` steps seed state; only `When` drives the interface.
- [ ] Every `Then` names something now true for the customer.
- [ ] Each green scenario was seen to fail when its behavior broke.
- [ ] Personas are synthetic: invented names, no real people or emails.
- [ ] Scenario wording uses the product's own terms, not route or component names.
