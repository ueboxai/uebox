#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "InputCoreTypes.h"

// A bounded program inside a single pie.run. It can move the current pawn
// and send keys, never call gameplay functions or set the observed properties.
class FUAL_PlayScenario
{
public:
	bool Parse(const FJsonObject& Data);
	void Tick(UWorld* World, TFunctionRef<void()> Capture);
	void ReleaseKey();
	TSharedPtr<FJsonObject> Report() const;
	bool Done() const { return !Error.IsEmpty() || TargetIndex >= Targets.Num(); }

private:
	struct FStep
	{
		TOptional<FVector> Offset;
		FKey Key;
		double Radius = 0;
		int32 Wait = 3;
		int32 Hold = 1;
		bool bFrame = false;
	};

	TArray<FString> Targets, Watch;
	TArray<FStep> Steps;
	TArray<TSharedPtr<FJsonValue>> Samples;
	TWeakObjectPtr<AActor> Target;
	int32 TargetIndex = 0;
	int32 StepIndex = 0;
	int32 Ticks = 0;
	int32 Settle = 0;
	double LastTime = -1;
	bool bAccepted = false;
	bool bPlayerInput = false;
	TWeakObjectPtr<UWorld> KeyWorld;
	FKey HeldKey;
	FString Error;
};
