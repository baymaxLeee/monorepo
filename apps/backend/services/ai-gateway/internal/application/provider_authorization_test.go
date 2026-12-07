package application

import (
	"context"
	"errors"
	"testing"
)

func TestProviderMutationsRequireSuperAdmin(t *testing.T) {
	t.Parallel()
	service := ProviderService{}
	actor := Actor{
		UserID: "workspace-admin", WorkspaceID: "workspace", TenantID: "tenant",
		WorkspaceRole: "workspace_admin", Roles: map[string]bool{},
	}
	operations := map[string]func() error{
		"create": func() error {
			_, err := service.Create(context.Background(), actor, CreateProvider{})
			return err
		},
		"update": func() error {
			_, err := service.Update(context.Background(), actor, ProviderPublic{}, nil)
			return err
		},
		"delete": func() error { return service.Delete(context.Background(), actor, "provider") },
		"bulk delete": func() error {
			_, err := service.BulkDelete(context.Background(), actor, []string{"provider"})
			return err
		},
		"set default": func() error {
			_, err := service.SetDefault(context.Background(), actor, "provider")
			return err
		},
		"test": func() error {
			_, err := service.Test(context.Background(), actor, "provider", TestProviderInput{})
			return err
		},
	}
	for name, operation := range operations {
		t.Run(name, func(t *testing.T) {
			var applicationError *Error
			if err := operation(); !errors.As(err, &applicationError) || applicationError.Status != 403 || applicationError.Message != "super_admin role required" {
				t.Fatalf("error = %#v", err)
			}
		})
	}
}

func TestSuperAdminPassesProviderManagementAuthorization(t *testing.T) {
	t.Parallel()
	if err := RequireSuperAdmin(Actor{Roles: map[string]bool{"super_admin": true}}); err != nil {
		t.Fatal(err)
	}
}
