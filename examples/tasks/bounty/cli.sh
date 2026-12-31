#!/usr/bin/env bash
# The bounty shape with the vapi CLI: everyone may enter, the poster picks the winners.
# POSTER_ACCOUNT and ENTRANT_ACCOUNT name the local wallets. Run ./cli.sh --help for the steps.
set -euo pipefail

VAPI="${VAPI:-vapi}"
EXPLORER_URL="${EXPLORER_URL:-https://basescan.org}"
ENTRANT_ACCOUNT="${ENTRANT_ACCOUNT:-${WORKER_ACCOUNT:-}}"

usage() {
  cat <<'EOF'
Usage: ./cli.sh <step> [arguments]

Steps, in order (side, where it runs):
  post                    poster   CLI  posts and funds the bounty (WINNERS x REWARD, default 2 x 0.5 USDC)
  enter <id> <proof-url> [duration]
                          entrant  CLI  submits proof for an entry (duration: when the bounty sets none)
  commit <id>             entrant  CLI  commits the stored entry onchain before the deadline
  entries <id>            poster   CLI  lists the entries vAPI recorded
  award <id> <a,b>        poster   CLI  after the deadline: pays every winner in one transaction
  expire <id>             poster   CLI  after deadline + choice window with no winner: returns the money
  show <id>               poster   CLI  shows the bounty state and the next action

Environment: POSTER_ACCOUNT, ENTRANT_ACCOUNT (defaults to WORKER_ACCOUNT), WINNERS (2),
REWARD (0.5), CHOICE_WINDOW (86400 seconds), DEADLINE (1d), TITLE, BRIEF, DELIVERABLE.
APPROVE=1 adds --yes, which approves a funding above the account's approval threshold.
Needs jq for the one-line summaries; without jq it prints the JSON.
EOF
}

# run <account> <jq summary> <vapi task arguments...>
# Runs one `vapi task ... --json` command. Prints the summary, evaluated against the JSON
# result, and the explorer link when the step sent a transaction.
run() {
  local account="$1" summary="$2" output status=0
  shift 2
  output="$("$VAPI" task "$@" --account "$account" --json)" || status=$?
  if ! command -v jq >/dev/null; then
    printf '%s\n' "$output"
    return "$status"
  fi
  if [[ "$status" -eq 0 ]]; then
    jq -rs --arg explorer "$EXPLORER_URL" "last | ($summary),
      (.operation.transactionHash // .funding.operation.transactionHash // empty
        | \"Transaction: \(\$explorer)/tx/\(.)\")" <<<"$output"
    return 0
  fi
  # A failed `post --fund` can leave the task posted but unfunded: name it and say how to
  # fund it, because running `post` again would create and fund a second task.
  jq -rs --arg explorer "$EXPLORER_URL" --arg account "$account" --argjson status "$status" \
    --argjson posting "${posting:-0}" '
    last | (if $posting == 1 then .workOrder.id // null else null end) as $id
    | if $status == 3 and $id == null then
        "Nothing was signed: approval needed. Rerun this step with APPROVE=1 to pass --yes."
      elif $status == 3 then
        "Posted task \($id) but did not fund it: approval needed. Do not post again.",
        "Next: vapi task fund \($id) --account \($account) --yes"
      else
        "Refused: \(.error.code // .reason // "error"): \(.error.message // "")",
        (if $id then "Task \($id) is posted; funding did not finish. Do not post again." else empty end),
        (.next.command // (if $id then "vapi task fund \($id) --account \($account)" else empty end)
          // empty | "Next: \(.)")
      end,
      (.operation.transactionHash // .funding.operation.transactionHash
        // .error.operation.transactionHash // empty
        | "A transaction was sent; check it: \($explorer)/tx/\(.)")' <<<"$output"
  return "$status"
}

need() { [[ -n "${2:-}" ]] || { echo "Missing $1. Run ./cli.sh --help." >&2; exit 1; }; }
yes=()
if [[ "${APPROVE:-}" == "1" ]]; then yes=(--yes); fi
posting=0 # set by the post step only

step="${1:---help}"
shift || true
case "$step" in
  post)
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    posting=1
    printf '%s' "${BRIEF:-Post a public link that says hello from the vAPI starter kit. The best two entries win.}" |
      run "$POSTER_ACCOUNT" '"Posted and funded bounty \(.workOrder.id)."' \
        post --title "${TITLE:-Starter kit bounty}" --brief - --shape bounty \
        --deliverable "${DELIVERABLE:-A public link to a page that says hello from the vAPI starter kit.}" \
        --winners "${WINNERS:-2}" --reward-per-winner "${REWARD:-0.5}" \
        --choice-window "${CHOICE_WINDOW:-86400}" --deadline "${DEADLINE:-1d}" \
        --fund ${yes[@]+"${yes[@]}"}
    ;;
  enter)
    need "bounty id" "${1:-}"
    need "proof URL" "${2:-}"
    : "${ENTRANT_ACCOUNT:?Set ENTRANT_ACCOUNT or WORKER_ACCOUNT to the entrant wallet name}"
    duration=()
    if [[ -n "${3:-}" ]]; then duration=(--duration "$3"); fi
    run "$ENTRANT_ACCOUNT" '"Submitted a bounty entry."' submit "$1" --proof "$2" ${duration[@]+"${duration[@]}"}
    ;;
  commit)
    need "bounty id" "${1:-}"
    : "${ENTRANT_ACCOUNT:?Set ENTRANT_ACCOUNT or WORKER_ACCOUNT to the entrant wallet name}"
    run "$ENTRANT_ACCOUNT" '"Committed the bounty entry."' submit "$1" --action commit
    ;;
  entries)
    need "bounty id" "${1:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '((.workOrder.proposals // [])[] | "\(.providerAddress) · \(.state)"),
      (if ((.workOrder.proposals // []) | length) == 0 then "No entries yet." else empty end)' \
      show "$1"
    ;;
  award)
    need "bounty id" "${1:-}"
    need "comma-separated winner addresses" "${2:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '"Paid the winners; unused rewards went back to the poster."' \
      award "$1" --winners "$2"
    ;;
  expire)
    need "bounty id" "${1:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '"Expired the bounty; the money went back to the poster."' \
      cancel "$1" expire
    ;;
  show)
    need "bounty id" "${1:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '"\(.workOrder.id) · \(.lifecycle.state // "unknown") · next: \(if .nextAction == null then "not known to this version" else .nextAction.action end)"' \
      show "$1"
    ;;
  -h | --help | help) usage ;;
  *)
    usage >&2
    exit 1
    ;;
esac
