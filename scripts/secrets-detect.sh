#!/bin/bash
# secrets-detect.sh — Pre-commit hook to detect committed secrets
#
# Scans staged files for common secret patterns (API keys, passwords, tokens,
# private keys, etc.) and blocks the commit if any are found.
#
# Usage: 
#   cp scripts/secrets-detect.sh .git/hooks/pre-commit
#   chmod +x .git/hooks/pre-commit

set -e

# Patterns that indicate a potential secret
SECRET_PATTERNS=(
  'sk-[a-zA-Z0-9]{20,}'              # Stripe/Lit-style keys
  'pk_[a-zA-Z0-9]{20,}'              # Publishable keys
  'ghp_[a-zA-Z0-9]{20,}'             # GitHub personal access tokens
  'gho_[a-zA-Z0-9]{20,}'             # GitHub OAuth tokens
  'ghs_[a-zA-Z0-9]{20,}'             # GitHub server tokens
  'AIza[0-9A-Za-z\-_]{35}'           # Google API keys
  'xoxb-[0-9a-zA-Z\-]+'              # Slack bot tokens
  'xoxp-[0-9a-zA-Z\-]+'              # Slack user tokens
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'  # PEM private keys
  '-----BEGIN RSA PRIVATE KEY-----'
  '-----BEGIN EC PRIVATE KEY-----'
  'ABUNDANCE_ADMIN_PASSWORD\s*=\s*.{8,}'  # Admin passwords in env
  'LIT_API_KEY\s*=\s*.{8,}'          # Lit API keys in env
  'WALLETCONNECT_PROJECT_ID\s*=\s*.{8,}' # WalletConnect project IDs
  'CHAINALYSIS_API_KEY\s*=.{8,}'     # Chainalysis keys
  'TRM_API_KEY\s*=.{8,}'             # TRM keys
)

FOUND_SECRET=0

echo "🔍 Scanning staged files for secrets..."

# Get list of staged files
STAGED_FILES=$(git diff --cached --name-only --diff-filter=ACM)

if [ -z "$STAGED_FILES" ]; then
  echo "No staged files. Skipping secret scan."
  exit 0
fi

for FILE in $STAGED_FILES; do
  # Skip binary files
  if git diff --cached --numstat "$FILE" | grep -q '-'; then
    continue
  fi

  # Get file content from index
  CONTENT=$(git show ":$FILE" 2>/dev/null) || continue

  for PATTERN in "${SECRET_PATTERNS[@]}"; do
    if echo "$CONTENT" | grep -qiE -- "$PATTERN"; then
      echo "❌ POTENTIAL SECRET DETECTED in $FILE"
      echo "   Pattern matched: $PATTERN"
      FOUND_SECRET=1
    fi
  done
done

if [ "$FOUND_SECRET" -eq 1 ]; then
  echo ""
  echo "🚫 Commit blocked: potential secrets detected in staged files."
  echo "   Remove secrets and use environment variables instead."
  echo "   To bypass (not recommended): git commit --no-verify"
  exit 1
fi

echo "✓ No secrets detected in staged files."
exit 0
