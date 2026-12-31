#!/usr/bin/env bash
# The task shape with the vapi CLI: the poster hires one worker, then pays the milestone.
# POSTER_ACCOUNT and WORKER_ACCOUNT name two local wallets. Run ./cli.sh --help for the steps.
set -euo pipefail

VAPI="${VAPI:-vapi}"
EXPLORER_URL="${EXPLORER_URL:-https://basescan.org}"

usage() {
  cat <<'EOF'
Usage: ./cli.sh <step> [arguments]

Steps, in order (side, where it runs):
  post                                  poster  CLI  posts and funds the task (AMOUNT, default 1 USDC)
  offer <id> <price> <duration> <note>  worker  CLI  sends an offer
  pending <poster|worker>               either  CLI  lists what that side has to do next
  ask-to-sign <id> <worker>             poster  CLI  asks the worker to sign award consent; moves no money
  sign <id>                             worker  CLI  signs award consent
  award <id> <worker>                   poster  CLI  awards the task while the consent lasts (up to 24 hours)
  submit <id> <proof-url>               worker  CLI  submits milestone 0
  approve <id>                          poster  CLI  approves milestone 0 and pays the worker
  show <id>                             poster  CLI  shows the task state and the next action

Environment: POSTER_ACCOUNT, WORKER_ACCOUNT, AMOUNT (1), DEADLINE (2d), TITLE, BRIEF, DELIVERABLE.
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
    printf '%s' "${BRIEF:-Reply with a link to a public page that says hello from the vAPI starter kit.}" |
      run "$POSTER_ACCOUNT" '"Posted and funded task \(.workOrder.id)."' \
        post --title "${TITLE:-Starter kit task}" --brief - \
        --deliverable "${DELIVERABLE:-A public link to a page that says hello from the vAPI starter kit.}" \
        --amount "${AMOUNT:-1}" --deadline "${DEADLINE:-2d}" --fund ${yes[@]+"${yes[@]}"}
    ;;
  offer)
    need "task id" "${1:-}"
    need "price in USD" "${2:-}"
    need "duration" "${3:-}"
    need "note" "${4:-}"
    : "${WORKER_ACCOUNT:?Set WORKER_ACCOUNT to the worker wallet name}"
    run "$WORKER_ACCOUNT" '"Sent an offer."' propose "$1" --price "$2" --duration "$3" --note "$4"
    ;;
  pending)
    if [[ "${1:-poster}" == "worker" ]]; then
      acct="${WORKER_ACCOUNT:?Set WORKER_ACCOUNT to the worker wallet name}"
    else
      acct="${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    fi
    # The CLI's own listing: one safe line per action, with amount, due time and link.
    "$VAPI" task pending --account "$acct"
    ;;
  ask-to-sign)
    need "task id" "${1:-}"
    need "worker address" "${2:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '(if .outcome == "already-signed" then "\(.providerAddress) already signed award consent."
      elif .outcome == "already-requested" then "You already asked \(.providerAddress) to sign award consent."
      elif .outcome == "requested" or .outcome == null then "Asked \(.providerAddress) to sign award consent."
      else "Check award consent for this task." end)
      + " No money moved. The award window closes at \(.validUntil)."' \
      award "$1" --worker "$2" --action request-consent
    ;;
  sign)
    need "task id" "${1:-}"
    : "${WORKER_ACCOUNT:?Set WORKER_ACCOUNT to the worker wallet name}"
    run "$WORKER_ACCOUNT" '"Signed award consent. The poster can award now."' \
      sign "$1" --action award-consent
    ;;
  award)
    need "task id" "${1:-}"
    need "worker address" "${2:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '"Awarded the task. The worker can start."' award "$1" --worker "$2"
    ;;
  submit)
    need "task id" "${1:-}"
    need "proof URL" "${2:-}"
    : "${WORKER_ACCOUNT:?Set WORKER_ACCOUNT to the worker wallet name}"
    run "$WORKER_ACCOUNT" '"Submitted milestone 0."' milestone "$1" --index 0 submit --proof "$2"
    ;;
  approve)
    need "task id" "${1:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '"Approved milestone 0; the worker is paid."' \
      milestone "$1" --index 0 approve
    ;;
  show)
    need "task id" "${1:-}"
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
