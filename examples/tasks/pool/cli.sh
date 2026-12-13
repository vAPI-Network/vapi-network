#!/usr/bin/env bash
# The pool shape with the vapi CLI: every eligible claimant is paid a fixed reward.
# On Base mainnet vAPI refuses new pools with shape_unavailable for now. Use a funded pool.
# POSTER_ACCOUNT and CLAIMANT_ACCOUNT name the local wallets.
set -euo pipefail

VAPI="${VAPI:-vapi}"
EXPLORER_URL="${EXPLORER_URL:-https://basescan.org}"
CLAIMANT_ACCOUNT="${CLAIMANT_ACCOUNT:-${WORKER_ACCOUNT:-}}"

usage() {
  cat <<'EOF'
Usage: ./cli.sh <step> [arguments]

Steps, in order (side, where it runs):
  post                           poster    CLI  posts and funds the pool (REWARD per claim, BUDGET; default 0.25 and 1 USDC)
  claim <id> <proof-url> [note]  claimant  CLI  submits a claim with proof
  claims <id>                    poster    CLI  lists the claims and their payouts
  pay <id> <claimant>            poster    CLI  pays one claim
  close <id>                     poster    CLI  closes the pool and returns the unused budget
  show <id>                      poster    CLI  shows the pool state and the next action

Environment: POSTER_ACCOUNT, CLAIMANT_ACCOUNT (defaults to WORKER_ACCOUNT), REWARD (0.25),
BUDGET (1), GATE (open or proven, default open),
OPEN_CHECK (vapi-id, invite or allowlist; only with GATE=open), INVITE_CODE (claim with an invite), DEADLINE (2d), CLAIMS_CLOSE (optional), TITLE, BRIEF.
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
    terms=(--gate "${GATE:-open}")
    # The CLI checks both values and refuses an open check without --gate open.
    if [[ -n "${OPEN_CHECK:-}" ]]; then
      terms+=(--open-check "$OPEN_CHECK")
    elif [[ "${GATE:-open}" == "open" ]]; then
      terms+=(--open-check vapi-id)
    fi
    if [[ -n "${CLAIMS_CLOSE:-}" ]]; then terms+=(--claims-close "$CLAIMS_CLOSE"); fi
    printf '%s' "${BRIEF:-Post a public link that says hello from the vAPI starter kit and claim the reward.}" |
      run "$POSTER_ACCOUNT" '"Posted and funded pool \(.workOrder.id)."' \
        post --title "${TITLE:-Starter kit pool}" --brief - --shape pool \
        --reward-per-claim "${REWARD:-0.25}" --budget "${BUDGET:-1}" --verifier poster \
        "${terms[@]}" --deadline "${DEADLINE:-2d}" --fund ${yes[@]+"${yes[@]}"}
    ;;
  claim)
    need "pool id" "${1:-}"
    need "proof URL" "${2:-}"
    : "${CLAIMANT_ACCOUNT:?Set CLAIMANT_ACCOUNT or WORKER_ACCOUNT to the claimant wallet name}"
    extra=()
    if [[ -n "${3:-}" ]]; then extra=(--note "$3"); fi
    if [[ -n "${INVITE_CODE:-}" ]]; then extra+=(--invite-code "$INVITE_CODE"); fi
    run "$CLAIMANT_ACCOUNT" '"Submitted a pool claim."' claim "$1" --proof "$2" ${extra[@]+"${extra[@]}"}
    ;;
  claims)
    need "pool id" "${1:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    # shellcheck disable=SC2016 # $explorer is a jq variable that run() sets.
    run "$POSTER_ACCOUNT" '(.claims[] | "\(.claimant) · checker \(.checker.status) · " +
        (if .confirmedPayout then "paid \($explorer)/tx/\(.confirmedPayout.txHash)"
         elif .closure == null then "not paid"
         elif (.closure | type) != "object" then "status unknown"
         elif .closure.code == "claimant_paid" then "wallet already paid in this pool"
         elif .closure.code == "pool_closed" then "pool closed"
         else "claim closed" end)),
      (if (.claims | length) == 0 then "No claims yet." else empty end)' \
      pool-claims "$1"
    ;;
  pay)
    need "pool id" "${1:-}"
    need "claimant address" "${2:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '"Paid the claim."' claim "$1" --claimant "$2"
    ;;
  close)
    need "pool id" "${1:-}"
    : "${POSTER_ACCOUNT:?Set POSTER_ACCOUNT to the poster wallet name}"
    run "$POSTER_ACCOUNT" '"Closed the pool; the unused budget went back to the poster."' \
      cancel "$1" pool
    ;;
  show)
    need "pool id" "${1:-}"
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
