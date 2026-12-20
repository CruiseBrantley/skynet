#!/bin/bash
# Skynet Configuration and Environment Backup Utility
# Securely archives all unversioned, sensitive, and local state files locally
# and mirrors them to the Raspberry Pi off-box backup target.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_DIR" || exit 1

BACKUP_DIR="$HOME/skynet-backups"
TIMESTAMP=$(date +"%Y-%m-%d_%H-%M-%S")
ARCHIVE_NAME="skynet_config_backup_$TIMESTAMP.tar.gz"
REMOTE_TARGET="${SKYNET_BACKUP_REMOTE:-pi@192.168.50.60}"
REMOTE_DIR="${SKYNET_BACKUP_REMOTE_DIR:-~/skynet-backups}"
FALLBACK_REMOTE_TARGET="${SKYNET_BACKUP_FALLBACK_REMOTE:-cruis@192.168.50.100}"
FALLBACK_REMOTE_DIR="${SKYNET_BACKUP_FALLBACK_DIR:-skynet-backups}"
SSH_KEY="${SKYNET_BACKUP_SSH_KEY:-$HOME/.ssh/openclaw_id_ed25519}"
LOCAL_RETENTION_DAYS="${SKYNET_BACKUP_LOCAL_DAYS:-14}"
REMOTE_RETENTION_DAYS="${SKYNET_BACKUP_REMOTE_DAYS:-30}"

# Create the external backup directory if it doesn't exist
mkdir -p "$BACKUP_DIR"

echo "=== Skynet Backup Utility ==="
echo "Target: $BACKUP_DIR/$ARCHIVE_NAME"
echo "Aggregating unversioned state and configuration files..."

# Array of critical local files/directories
FILES=(
    ".env"
    "service-account.json"
    "youtube_cookies.txt"
    "metadata_cache.json"
    "config/"
    "data/"
)

# Filter out targets that don't exist currently to avoid tar errors
VALID_FILES=()
for FILE in "${FILES[@]}"; do
    # -e checks if file/directory exists
    if [ -e "$FILE" ]; then
        VALID_FILES+=("$FILE")
        echo "  -> Found: $FILE"
    else
        echo "  -> Missing (Skipping): $FILE"
    fi
done

if [ ${#VALID_FILES[@]} -eq 0 ]; then
    echo "ERROR: No configuration files found to backup. Are you running this from the Skynet root?"
    exit 1
fi

echo ""
echo "Compressing into archive..."
tar -czf "$BACKUP_DIR/$ARCHIVE_NAME" "${VALID_FILES[@]}"

if [ $? -eq 0 ]; then
    echo "SUCCESS: Local backup complete: $BACKUP_DIR/$ARCHIVE_NAME"

    # Prune local backups older than retention window
    find "$BACKUP_DIR" -name "skynet_config_backup_*.tar.gz" -type f -mtime +"$LOCAL_RETENTION_DAYS" -delete 2>/dev/null || true

    # Mirror archive to Raspberry Pi over SSH (with fallback to 3070 laptop if RPi is offline)
    OFFBOX_SYNCED=0
    if [ -n "$REMOTE_TARGET" ] && [ -f "$SSH_KEY" ]; then
        echo "Syncing backup to $REMOTE_TARGET:$REMOTE_DIR ..."
        ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=5 "$REMOTE_TARGET" "mkdir -p $REMOTE_DIR" && \
        scp -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=5 "$BACKUP_DIR/$ARCHIVE_NAME" "$REMOTE_TARGET:$REMOTE_DIR/" && \
        ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=5 "$REMOTE_TARGET" "find $REMOTE_DIR -name 'skynet_config_backup_*.tar.gz' -type f -mtime +$REMOTE_RETENTION_DAYS -delete"
        if [ $? -eq 0 ]; then
            echo "SUCCESS: Off-box backup mirrored to $REMOTE_TARGET:$REMOTE_DIR/$ARCHIVE_NAME"
            OFFBOX_SYNCED=1
        else
            echo "WARNING: Off-box SSH backup to $REMOTE_TARGET failed; trying fallback..."
        fi
    fi

    if [ "$OFFBOX_SYNCED" -eq 0 ] && [ -n "$FALLBACK_REMOTE_TARGET" ] && [ -f "$SSH_KEY" ]; then
        echo "Syncing backup to fallback $FALLBACK_REMOTE_TARGET:$FALLBACK_REMOTE_DIR ..."
        ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=5 "$FALLBACK_REMOTE_TARGET" "powershell -NoProfile -Command \"New-Item -ItemType Directory -Force -Path \\\"\$HOME\\\\$FALLBACK_REMOTE_DIR\\\" | Out-Null\"" && \
        scp -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=5 "$BACKUP_DIR/$ARCHIVE_NAME" "$FALLBACK_REMOTE_TARGET:$FALLBACK_REMOTE_DIR/" && \
        ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=5 "$FALLBACK_REMOTE_TARGET" "powershell -NoProfile -Command \"Get-ChildItem -Path \\\"\$HOME\\\\$FALLBACK_REMOTE_DIR\\\" -Filter 'skynet_config_backup_*.tar.gz' | Where-Object { \$_.LastWriteTime -lt (Get-Date).AddDays(-$REMOTE_RETENTION_DAYS) } | Remove-Item -Force\""
        if [ $? -eq 0 ]; then
            echo "SUCCESS: Off-box backup mirrored to fallback $FALLBACK_REMOTE_TARGET:$FALLBACK_REMOTE_DIR/$ARCHIVE_NAME"
            OFFBOX_SYNCED=1
        else
            echo "WARNING: Off-box SSH backup to fallback $FALLBACK_REMOTE_TARGET also failed (local backup preserved)."
        fi
    fi

    echo ""
    echo "To restore this backup on a fresh git clone:"
    echo "  1. Copy the archive into your new 'skynet' directory."
    echo "  2. Run:  tar -xzf $ARCHIVE_NAME"
else
    echo "ERROR: Compression failed."
    exit 1
fi
