package bootstrap

import (
	"log/slog"

	applicationdeletion "github.com/example/monorepo/canvas/internal/application/deletion"
	applicationquota "github.com/example/monorepo/canvas/internal/application/quota"
	applicationtask "github.com/example/monorepo/canvas/internal/application/task"
	deletionpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/deletion"
	quotapersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/quota"
	taskpersistence "github.com/example/monorepo/canvas/internal/infrastructure/persistence/task"
	persistencetransaction "github.com/example/monorepo/canvas/internal/infrastructure/persistence/transaction"
)

type tasksModule struct {
	taskRepository     *taskpersistence.Repository
	deletionRepository *deletionpersistence.Repository
	deletionQueue      *applicationdeletion.Queue
	quotaRepository    *quotapersistence.Repository
	quotaService       *applicationquota.Service
	executions         *applicationtask.ActiveExecutions
}

func buildTasks(
	db *persistencetransaction.Store,
) tasksModule {
	log := slog.Default()
	taskRepository := taskpersistence.NewRepository(db)
	deletionRepository := deletionpersistence.NewRepository(db)
	deletionQueue := applicationdeletion.NewQueue(deletionRepository)
	quotaRepository := quotapersistence.NewRepository(db, log)
	quotaService := applicationquota.NewService(applicationquota.Modes{}, unavailableQuotaLimits{}, quotaRepository, utcClock{})
	executions := applicationtask.NewActiveExecutions()
	return tasksModule{
		taskRepository:     taskRepository,
		deletionRepository: deletionRepository,
		deletionQueue:      deletionQueue,
		quotaRepository:    quotaRepository,
		quotaService:       quotaService,
		executions:         executions,
	}
}
