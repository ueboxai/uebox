#pragma once

#include "CoreMinimal.h"

class FJsonObject;

// Game-thread only. Snapshots contain values, never references to editor objects.
namespace UAL_CodexHandoff
{
	void RegisterMenus();
	void Shutdown();
	TSharedPtr<FJsonObject> FindSnapshot(const FString& Id);
}
