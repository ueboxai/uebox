#pragma once

#include "CoreMinimal.h"

class UBlueprint;
class FJsonObject;

// Declare before opening the transaction. Destruction observes the engine after
// compilation, cancellations and partial failures, including early returns.
class FUAL_BlueprintChange
{
public:
	FUAL_BlueprintChange(UBlueprint* InBlueprint, const TCHAR* InAction);
	~FUAL_BlueprintChange();

	static void RegisterCommands(TMap<FString, TFunction<void(const TSharedPtr<FJsonObject>&, const FString)>>& Commands);
	static void Shutdown();

private:
	TWeakObjectPtr<UBlueprint> Blueprint;
	FString Action;
	TMap<FString, FString> Before;
	int32 UndoDepth;
};
