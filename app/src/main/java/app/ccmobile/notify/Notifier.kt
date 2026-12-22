package app.ccmobile.notify

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.ccmobile.MainActivity
import app.ccmobile.ui.resetTime
import app.ccmobile.R
import app.ccmobile.data.Approval
import app.ccmobile.data.SessionSummary
import app.ccmobile.data.StepsText

object Notifier {
    const val CHANNEL_APPROVALS = "approvals"
    const val CHANNEL_SERVICE = "service"
    const val CHANNEL_ACTIVITY = "activity"
    const val CHANNEL_FINISHED = "finished"
    const val SERVICE_ID = 1
    /** Working and paused notifications, tagged with the session id. */
    private const val TASK_ID = 2
    /** Finished notifications, tagged with the session id; separate so they alert instead of silently updating. */
    private const val FINISHED_ID = 3
    const val EXTRA_SID = "sid"

    fun createChannels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_APPROVALS, "Approvals", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "AGY is waiting for you to allow or deny an action"
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_SERVICE, "Connection", NotificationManager.IMPORTANCE_MIN).apply {
                description = "Keeps the connection to the bridge open"
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ACTIVITY, "AGY's progress", NotificationManager.IMPORTANCE_LOW).apply {
                description = "What AGY is doing in each running task"
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_FINISHED, "Finished tasks", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "AGY finished a task or stopped with an error"
            },
        )
    }

    fun canPost(context: Context) =
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun openSessionIntent(context: Context, sid: String?): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .apply { sid?.let { putExtra(EXTRA_SID, it) } }
        return PendingIntent.getActivity(context, sid.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    fun showApproval(context: Context, approval: Approval) {
        if (!canPost(context)) return
        fun action(decision: String, label: String) = NotificationCompat.Action(
            0, label,
            PendingIntent.getBroadcast(
                context, (approval.requestId + decision).hashCode(),
                ApprovalReceiver.intent(context, approval, decision),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ),
        )
        if (approval.questions.isNotEmpty()) {
            // A question needs an answer chosen in the app, which notification buttons can't give.
            val q = approval.questions.first()
            val question = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
                .setSmallIcon(R.drawable.ic_shield)
                .setContentTitle("AGY has a question")
                .setContentText(q.question)
                .setSubText(approval.sessionTitle)
                .setStyle(NotificationCompat.BigTextStyle().bigText(q.question + "\n" + q.options.joinToString(" · ") { it.label }))
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(openSessionIntent(context, approval.sid))
                .setAutoCancel(true)
                .build()
            @Suppress("MissingPermission")
            NotificationManagerCompat.from(context).notify(approval.requestId, 0, question)
            return
        }
        val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
            .setSmallIcon(R.drawable.ic_shield)
            .setContentTitle("Allow ${approval.toolName}?")
            .setContentText(approval.summary)
            .setSubText(approval.sessionTitle)
            .setStyle(NotificationCompat.BigTextStyle().bigText(approval.detail.take(600)))
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openSessionIntent(context, approval.sid))
            .setAutoCancel(true)
            .addAction(action("deny", "Deny"))
            .addAction(action("allow", "Allow once"))
            .build()
        @Suppress("MissingPermission")
        NotificationManagerCompat.from(context).notify(approval.requestId, 0, notification)
    }

    /** Ongoing notification for a working task: what Claude is doing and for how long. Android 16 shows it as a Live Update. */
    fun showWorking(context: Context, session: SessionSummary, since: Long) {
        if (!canPost(context)) return
        val waiting = session.status == "needs_approval"
        val steps = session.steps
        val hasSteps = steps.isNotEmpty()
        val counts = if (hasSteps) StepsText.counts(steps) else null
        val contentText = when {
            waiting -> "Waiting for you to approve"
            hasSteps -> StepsText.currentStepTitle(steps)?.let { "${counts!!.done}/${counts.total} · $it" }
                ?: StepsText.summaryLine(steps)
            else -> session.lastActivity.ifBlank { "Working…" }
        }
        val shortChip = when {
            waiting -> "Approve"
            hasSteps -> StepsText.shortBadge(steps)
            else -> "Working"
        }
        val builder = NotificationCompat.Builder(context, CHANNEL_ACTIVITY)
            .setSmallIcon(R.drawable.ic_terminal)
            .setContentTitle(session.title)
            .setContentText(contentText)
            .setSubText(session.repoName)
            .setShortCriticalText(shortChip)
            .apply {
                if (!waiting && counts != null) {
                    setProgress(counts.total, counts.done, false)
                } else {
                    setProgress(0, 0, !waiting)
                }
                if (hasSteps) {
                    setStyle(
                        NotificationCompat.BigTextStyle()
                            .bigText(StepsText.formatWorkingBigText(session, maxVisible = 7))
                            .setSummaryText(StepsText.summaryLine(steps)),
                    )
                }
            }
            .setWhen(since)
            .setShowWhen(true)
            .setUsesChronometer(true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setRequestPromotedOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setContentIntent(openSessionIntent(context, session.id))
            .addAction(
                0, if (session.stopping) "Force stop" else "Interrupt",
                PendingIntent.getBroadcast(
                    context, ("interrupt" + session.id).hashCode(), InterruptReceiver.intent(context, session.id),
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                ),
            )
        @Suppress("MissingPermission")
        NotificationManagerCompat.from(context).notify(session.id, TASK_ID, builder.build())
    }

    /** Replaces a task's working notification with one saying it finished, which sounds and pops up. */
    fun showFinished(context: Context, session: SessionSummary) {
        NotificationManagerCompat.from(context).cancel(session.id, TASK_ID)
        if (!canPost(context)) return
        val steps = session.steps
        val baseTitle = if (session.status == "error") "Stopped with an error" else "Finished"
        val title = if (steps.isNotEmpty()) "$baseTitle · ${StepsText.summaryLine(steps)}" else baseTitle
        val bigText = if (steps.isNotEmpty()) {
            (listOf(session.title) + StepsText.formatNotificationLines(steps, maxVisible = 7)).joinToString("\n")
        } else {
            listOf(session.title, session.lastActivity).filter { it.isNotBlank() }.joinToString("\n")
        }
        val notification = NotificationCompat.Builder(context, CHANNEL_FINISHED)
            .setSmallIcon(R.drawable.ic_check)
            .setContentTitle(title)
            .setContentText(session.title)
            .setSubText(session.repoName)
            .setStyle(NotificationCompat.BigTextStyle().bigText(bigText))
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openSessionIntent(context, session.id))
            .setAutoCancel(true)
            .build()
        @Suppress("MissingPermission")
        NotificationManagerCompat.from(context).notify(session.id, FINISHED_ID, notification)
    }

    /** Replaces a task's working notification when a usage limit pauses it. */
    fun showLimited(context: Context, session: SessionSummary) {
        if (!canPost(context)) return
        val at = session.resumeAt?.let { resetTime(it) }
        val text = when {
            session.autoContinue && at != null -> "Continues by itself at $at."
            at != null -> "Resets around $at. Open the task to continue."
            else -> "Open the task to continue."
        }
        val notification = NotificationCompat.Builder(context, CHANNEL_ACTIVITY)
            .setSmallIcon(R.drawable.ic_alert)
            .setContentTitle("Paused: ${session.lastActivity.ifBlank { "usage limit reached" }.lowercase()}")
            .setContentText(text)
            .setSubText(session.repoName)
            .setStyle(NotificationCompat.BigTextStyle().bigText("${session.title}\n$text"))
            .setContentIntent(openSessionIntent(context, session.id))
            .setAutoCancel(true)
            .build()
        @Suppress("MissingPermission")
        NotificationManagerCompat.from(context).notify(session.id, TASK_ID, notification)
    }

    fun cancelTask(context: Context, sid: String) {
        NotificationManagerCompat.from(context).cancel(sid, TASK_ID)
    }

    fun cancelFinished(context: Context, sid: String) {
        NotificationManagerCompat.from(context).cancel(sid, FINISHED_ID)
    }

    fun cancelApproval(context: Context, requestId: String) {
        NotificationManagerCompat.from(context).cancel(requestId, 0)
    }
}
