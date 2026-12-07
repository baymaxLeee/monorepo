package application

import (
	"context"
	"time"

	"github.com/example/monorepo/iam/internal/application/contracts"
)

type UserDirectoryStore interface {
	ListUsers(context.Context) ([]User, error)
}

type UserDirectoryService struct {
	store UserDirectoryStore
}

func NewUserDirectoryService(store UserDirectoryStore) *UserDirectoryService {
	return &UserDirectoryService{store: store}
}

func (service *UserDirectoryService) List(ctx context.Context) ([]contracts.PlatformUser, error) {
	users, err := service.store.ListUsers(ctx)
	if err != nil {
		return nil, err
	}
	result := make([]contracts.PlatformUser, 0, len(users))
	for _, user := range users {
		result = append(result, contracts.PlatformUser{
			ID:          user.ID,
			Account:     user.Account,
			Email:       user.Email,
			DisplayName: user.DisplayName,
			CreatedAt:   user.CreatedAt.UTC().Format(time.RFC3339),
		})
	}
	return result, nil
}
